# Developing Arbiter

## Requirements and checks

Use Node.js 14 or newer. The engine, trainer and tests have no runtime npm
dependencies.

```sh
npm run build
npm test
```

`npm run build` generates the standalone browser page, `index.html`, from
`web/shell.html`. It fills in the stylesheet, the engine, the portable trainer
and the web modules. `npm test` rejects a stale page before running the
verification suite. Never edit `index.html` by hand.

## Source layout

| Path | Responsibility |
| --- | --- |
| `arbiter-engine.js` | Chess rules, classical/neural evaluation, search and UCI |
| `training.js` | Portable self-play, replay, training, validation metrics and arena |
| `tools/train.js` | CLI arguments, checkpoint persistence and resume |
| `tools/match.js` | External UCI process lifecycle, paired matches, JSON and PGN |
| `tools/sprt.js` | Engine-vs-engine SPRT for testing changes |
| `tools/sync-browser.js` | Generate `index.html`; `--check` detects drift |
| `web/shell.html` | Page markup with generated-block markers |
| `web/app.css` | All app styles and board themes |
| `web/app.js` | Board, game flow, bots, coach, review, rating, settings |
| `web/coach.js` | Pure logic: move classes, accuracy, ratings, bots, PGN |
| `web/engine-client.js` | Web Worker search client with cancel and fallback |
| `web/pieces.js` | The original SVG piece set |
| `web/training-ui.js` | Lab tab: training worker, storage, import/export |
| `index.html` | Generated page; do not edit |
| `docs/benchmarks/` | Saved external match reports |
| `test/` | Correctness and integration checks |

`web/coach.js`, `web/engine-client.js` and `web/pieces.js` have no DOM access.
They load in Node, which is how `test/coach.js` and `test/web.js` exercise them.
`web/app.js` is the only module that touches the page. Every engine search in
the page goes through an `EngineClient`. Each client owns a worker, built from
a blob of the engine source with its own transposition table. A cancelled
search terminates its worker and restarts it, so stale results are never
delivered. The page keeps its own small engine for move validation and as a
fallback.

The page stores everything in `localStorage` under these keys:

- `arbiter.settings.v1`, `arbiter.setup.v1`: settings and the last game setup
- `arbiter.profile.v1`: rating, history and per-bot record
- `arbiter.games.v1`: the last 40 games with their reviews
- `arbiter.current.v1`: the unfinished game
- `arbiter.learning.v1`: the lab checkpoint

## Engine and learning interfaces

```js
const E = require('./arbiter-engine.js');
const independent = E.createEngine();
independent.loadNetwork(independent.createNetwork({ hidden: 32, seed: 1 }));
const result = independent.trainNetwork([
  { fen: '7k/8/8/8/8/8/P7/K7 w - - 0 1', target: 0.7 }
], { epochs: 4, learningRate: 0.01, seed: 1 });
console.log(result.lossBefore, result.lossAfter);
const model = independent.exportNetwork();
```

Targets are side-to-move probabilities in `[0, 1]`. `createNetwork` constructs
weights without loading them. `loadNetwork(null)` selects classical evaluation.
`evaluateClassical(position)` bypasses the network. `networkInfo()` describes
the active model. Loading or training weights clears cached search scores.
Engine instances keep weights and search tables separate.

```js
const trainer = require('./training.js')(independent);
const generation = trainer.runGeneration(null, null, {
  selfPlayGames: 8, arenaGames: 40, maxPlies: 240,
  moveTime: 10, maxDepth: 3, epochs: 4
});
```

`runGeneration(champion, replay, options, onProgress)` is synchronous. It returns
`candidate`, `champion`, `promoted`, `replay` and `report`. Pass the returned
champion and replay into the next call. The CLI handles persistence; browser
training runs the same code inside a worker.

Bot strength settings are plain objects passed to `chooseMove(position, cfg)`:
`{ depth, time, slack, wobble, blunder, book, bookPlies }`. `slack` and
`wobble` let a bot pick a near-best move. `blunder` is the chance of playing a
random searched move. `bookPlies` limits opening-book use. The browser bots in
`web/coach.js` are defined this way; numeric levels 1–5 still work.

Library option names differ from CLI flags: `selfPlayGames` maps to `--games`,
`arenaGames` to `--arena-games`, `moveTime` to `--movetime`, `maxDepth` to
`--depth`, `maxPlies` to `--max-plies`, and `maxReplay` to `--replay-size`.
The portable trainer's default cap is 160 plies and default epochs is 3;
the CLI and browser explicitly use 240 plies and 4 epochs.

## Verification coverage

- `test/perft.js`: 26 standard move-generation counts, including castling,
  en passant, promotions and pins.
- `test/engine.js`: evaluation symmetry, sampled SEE correctness, SAN
  round-trips, known tactics, and 1 ms searches that still complete depth 1.
- `test/neural.js`: Adam/SGD learning, incremental accumulators against full
  evaluation, validation, determinism, serialization, symmetry and fallback.
- `test/training.js`: replay/RNG resume, permanent game partitions, truncation,
  candidate continuation, SPRT and Hoeffding gates, and error restoration.
- `test/match.js`: fake UCI process integration, model loading, pairing, legal
  moves, malformed responses, timeouts, cleanup and JSON/PGN output.
- `test/sprt.js`: pentanomial statistics, decisions and a short real run.
- `test/coach.js`: accuracy, move classification thresholds, ratings, bot
  configurations, clocks and PGN round-trips.
- `test/web.js`: the engine client against a fake worker (cancellation, stale
  results, model replay after restart, fallback), the real worker body in an
  isolated context, the piece set and the generated page.
- `test/platform.js`: search labels, isolated engines, UCI model selection,
  `stop`/`isready` during `go infinite`, and CLI checkpoint/settings resume.

The page itself is checked in a real browser, outside `npm test`. The checks:

- play rated and training games by dragging and by clicking
- promotion, hints, undo, resign and abort, and the result dialog
- the review of a finished game and of an imported PGN
- the rating page, settings, the analysis board and the lab tab
- a phone-sized viewport
- no console errors

Playwright with Chromium works well for this.

## Testing engine changes with SPRT

```sh
npm run sprt -- --new ./arbiter-engine.js --base-ref HEAD~1 --movetime 50
```

`tools/sprt.js` plays the two engines from balanced openings with colours
reversed. Each opening takes a book line of random length (at least four plies)
and adds two random legal plies. A depth-6 search must then score it within 1.2
pawns. It updates a pentanomial
log-likelihood ratio after every pair and stops once it accepts H0
(`--elo0`, default 0) or H1 (`--elo1`, default 10).

`--base-ref` extracts the engine from any commit. `--new-option Name=Value` and
`--base-option` set UCI options. `--out` saves a JSON report. Small changes
need many pairs: a few Elo usually takes thousands. Keep a change only if
H1 is accepted. Use `--elo0 -10 --elo1 0` to check that a simplification is not
a regression.

## Change and release guidance

Preserve existing model format validation or version incompatible formats.
Keep the classical evaluator available. Changes to score scale affect training
labels and should be evaluated deliberately. Avoid mixing held-out games into
training or counting capped games as draws.

Use real paired matches to judge playing strength; a tactical pass or lower
training loss is insufficient evidence. Publish settings, game counts and
uncertainty with any rating claim. Individual arena confidence bounds do not
provide a guarantee across indefinitely repeated candidate tests.

Before uploading changes, rebuild, run `npm test`, and run `git diff --check`.
Training output under `.arbiter-training/` and `node_modules/` are ignored by
Git. Back up weights separately if they need to be preserved or shared.
