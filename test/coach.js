'use strict';
// Coach module: accuracy, move classification, ratings, bots, PGN helpers.
const assert = require('assert');
const E = require('../arbiter-engine.js');
const C = require('../web/coach.js');

const near = (a, b, eps, label) => assert(Math.abs(a - b) <= eps, label + ': ' + a + ' vs ' + b);

// Win percentage is symmetric, monotonic and saturates at mate scores.
near(C.winPercent(0), 50, 1e-9, 'even position');
near(C.winPercent(300) + C.winPercent(-300), 100, 1e-9, 'symmetry');
assert(C.winPercent(100) > C.winPercent(50));
assert.strictEqual(C.winPercent(E.MATE - 3), 100);
assert.strictEqual(C.winPercent(-E.MATE + 3), 0);

// Accuracy: no loss is ~100%, large losses approach 0, and a single blunder
// drags the game score below the plain average.
near(C.moveAccuracy(60, 60), 100, 0.01, 'no drop');
near(C.moveAccuracy(60, 70), 100, 0.01, 'gains are not rewarded above 100');
assert(C.moveAccuracy(80, 20) < 10);
const accs = [100, 100, 100, 100, 10];
assert(C.gameAccuracy(accs) < accs.reduce((a, b) => a + b) / accs.length);
assert.strictEqual(C.gameAccuracy([]), null);

// Classification: expected points lost against the best move, with
// chess.com's limits (0.02 / 0.05 / 0.10 / 0.20).
const cls = info => C.classifyMove(Object.assign({ bestScore: 0, playedScore: 0, isBest: false }, info)).cls;
assert.strictEqual(cls({ isBest: true }), 'best');
assert.strictEqual(cls({ book: true, playedScore: -500 }), 'book');
assert.strictEqual(cls({ playedScore: -20 }), 'excellent');
assert.strictEqual(cls({ playedScore: -45 }), 'good');
assert.strictEqual(cls({ playedScore: -80 }), 'inaccuracy');
assert.strictEqual(cls({ playedScore: -160 }), 'mistake');
assert.strictEqual(cls({ playedScore: -600 }), 'blunder');
near(C.expectedPoints(0), 0.5, 1e-12, 'even is half a point');
near(C.expectedPoints(E.MATE - 5), 1, 0, 'mate for the mover');
assert(C.expectedPoints(300, 2400) > C.expectedPoints(300, 1000), 'the same edge is worth more to a stronger player');
assert.strictEqual(C.ratingSlope(undefined), 1);
// Hanging a piece in an even position is a blunder at every rating.
[400, 800, 1200, 2000, 2800].forEach(r => assert.strictEqual(cls({ playedScore: -320, rating: r }), 'blunder', 'piece blunder at ' + r));
// Losing two pawns of a big advantage costs a weaker player less.
const lossAt = r => C.classifyMove({ bestScore: 600, playedScore: 400, isBest: false, rating: r }).loss;
assert(lossAt(800) !== lossAt(2400));
// A forced move is never graded down, and is not great or brilliant.
assert.strictEqual(cls({ legalCount: 1, playedScore: -400 }), 'best');
assert.strictEqual(cls({ legalCount: 1, isBest: true, bestScore: 100, secondScore: -900, sacrifice: true }), 'best');
// Miss: throwing away a winning position the opponent had just offered.
assert.strictEqual(cls({ bestScore: 300, playedScore: -200, opponentErred: true }), 'miss');
assert.strictEqual(cls({ bestScore: 300, playedScore: -200 }), 'blunder', 'no miss without an opponent error');
assert.strictEqual(cls({ bestScore: 900, playedScore: 450, opponentErred: true }), 'mistake', 'still winning afterwards: not a miss');
// Brilliant: a sound piece sacrifice, not in a bad position afterwards, and
// not crushing anyway with the best other move.
assert.strictEqual(cls({ isBest: true, sacrifice: true, bestScore: 80, playedScore: 80 }), 'brilliant');
assert.strictEqual(cls({ isBest: true, sacrifice: true, bestScore: 80, secondScore: 20 }), 'brilliant');
assert.strictEqual(cls({ isBest: true, sacrifice: true, bestScore: 2000, playedScore: 2000 }), 'best', 'no brilliancy when already crushing');
assert.strictEqual(cls({ isBest: true, sacrifice: true, bestScore: 900, secondScore: 700 }), 'best', 'crushing anyway without the sacrifice');
assert.strictEqual(cls({ isBest: true, sacrifice: true, bestScore: -150, playedScore: -150 }), 'best', 'a sacrifice that leaves a bad position');
assert.strictEqual(cls({ sacrifice: true, bestScore: 80, playedScore: -100 }), 'mistake', 'an unsound sacrifice');
// Great: the best move when every alternative changes the outcome.
assert.strictEqual(cls({ isBest: true, bestScore: 150, secondScore: -400 }), 'great', 'only move that holds');
assert.strictEqual(cls({ isBest: true, bestScore: 450, secondScore: 50 }), 'great', 'only move that keeps the win');
assert.strictEqual(cls({ isBest: true, bestScore: 150, secondScore: -200 }), 'best', 'the alternative still holds');
assert.strictEqual(cls({ isBest: true, bestScore: 1200, secondScore: 500 }), 'best', 'still winning either way');
assert.strictEqual(cls({ isBest: true, bestScore: 150, secondScore: 120 }), 'best');
assert.strictEqual(cls({ isBest: true, bestScore: 150 }), 'best', 'no great without an exact second score');
assert.strictEqual(cls({ isBest: true, bestScore: 29900, secondScore: 0 }), 'great', 'the only mate, when every other move loses');
assert.strictEqual(cls({ isBest: true, bestScore: 29900, secondScore: 0, mates: true }), 'best', 'checkmate itself is best, not great');
// Newer players get gentler limits for great moves.
assert.strictEqual(cls({ isBest: true, bestScore: 420, secondScore: 270, rating: 2400 }), 'best');
assert.strictEqual(cls({ isBest: true, bestScore: 420, secondScore: 270, rating: 900 }), 'great');
// A move better than the engine's own estimate is never penalised.
assert.strictEqual(cls({ bestScore: 0, playedScore: 40 }), 'best');

const summary = C.summarize([
  { color: 'w', cls: 'book', accuracy: 100 }, { color: 'b', cls: 'book', accuracy: 100 },
  { color: 'w', cls: 'best', accuracy: 100 }, { color: 'b', cls: 'blunder', accuracy: 5 }
]);
assert.strictEqual(summary.w.counts.best, 1);
assert.strictEqual(summary.b.counts.blunder, 1);
near(summary.w.accuracy, 100, 1e-9, 'book moves are excluded from accuracy');
assert(summary.b.accuracy < 10);
assert.strictEqual(C.describe({ cls: 'mistake', san: 'Qh5', bestSan: 'Nf3' }), 'Qh5 is a mistake. Best was Nf3.');
assert.strictEqual(C.describe({ cls: 'excellent', san: 'Nf3', bestSan: 'Nc3' }), 'Nf3 is excellent. Best was Nc3.');
assert.strictEqual(C.describe({ cls: 'inaccuracy', san: 'a3', bestSan: 'd4' }), 'a3 is an inaccuracy. Best was d4.');
C.CLASS_ORDER.forEach(name => assert(C.CLASSES[name] && C.CLASSES[name].symbol.length <= 2, 'class ' + name));
assert.strictEqual(summary.w.moves, 1, 'moves counts only non-book moves');

// "Played like": rises with accuracy, stays on the scale, needs enough moves,
// and pulls short games toward the middle of the scale.
const PL = C.PLAYED_LIKE;
let previous = -Infinity;
for (let acc = 0; acc <= 100; acc += 0.5) {
  const r = C.playedLike({ accuracy: acc, moves: 40 });
  assert(r >= previous, 'played like never falls as accuracy rises (' + acc + ')');
  assert(r >= PL.min && r <= PL.max && r % PL.step === 0, 'played like on the scale: ' + r);
  previous = r;
}
assert(C.playedLike({ accuracy: 99.5, moves: 40 }) >= 2300, 'near-perfect play rates as a strong bot');
assert(C.playedLike({ accuracy: 45, moves: 40 }) <= 500, 'very inaccurate play rates as a beginner');
assert.strictEqual(C.playedLike({ accuracy: 95, moves: PL.minMoves - 1 }), null, 'too few moves');
assert.strictEqual(C.playedLike({ accuracy: null, moves: 30 }), null);
assert.strictEqual(C.playedLike(null), null);
const shortGame = C.playedLike({ accuracy: 99, moves: PL.minMoves }), longGame = C.playedLike({ accuracy: 99, moves: 60 });
assert(shortGame < longGame && shortGame > PL.center, 'short games are shrunk toward the centre');
assert.strictEqual(C.playedLike({ accuracy: 88, counts: { best: 20, book: 6, mistake: 4 } }), C.playedLike({ accuracy: 88, moves: 24 }),
  'move count can come from the class counts of older reviews');

// Opening names use the longest matching prefix.
assert.strictEqual(C.openingName(['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4']), 'Ruy Lopez: Morphy Defense');
assert.strictEqual(C.openingName(['e4', 'c5']), 'Sicilian Defense');
assert.strictEqual(C.openingName([]), null);

// Ratings: equal opponents trade K/2 points; provisional players move faster;
// beating a stronger bot earns more than beating a weaker one.
let profile = C.newProfile();
assert(C.validProfile(profile));
assert.strictEqual(profile.rating, C.START_RATING);
const marlow = C.botById('marlow'), orion = C.botById('orion'), pip = C.botById('pip');
let outcome = C.applyResult(profile, marlow, 1, 1);
assert.strictEqual(outcome.delta, 20);
assert.strictEqual(outcome.profile.rating, 1020);
assert.strictEqual(outcome.profile.games, 1);
assert.strictEqual(outcome.profile.wins, 1);
assert.strictEqual(profile.games, 0, 'applyResult does not mutate its input');
assert(C.applyResult(profile, orion, 1, 1).delta > C.applyResult(profile, pip, 1, 1).delta);
assert(C.applyResult(profile, pip, 0, 1).delta < C.applyResult(profile, orion, 0, 1).delta);
for (let i = 0; i < 12; i++) profile = C.applyResult(profile, marlow, 0.5, i).profile;
assert.strictEqual(profile.games, 12);
assert.strictEqual(C.kFactor(profile.games, profile.rating), 24, 'established players use the smaller K');
assert.strictEqual(C.kFactor(30, 2100), 16);
assert.strictEqual(C.kFactor(3, 2100), 40);
assert.strictEqual(C.applyResult(profile, marlow, 1, 99).delta, Math.round(24 * (1 - C.expected(profile.rating, marlow.rating))));
assert(!C.validProfile({ version: 1, rating: 'x' }));
assert(!C.validProfile(null));

// Every bot configuration produces a legal move through the engine.
const start = new E.Position('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
const legal = start.legalMoves();
C.BOTS.forEach(bot => {
  const cfg = Object.assign({}, bot.cfg, { depth: Math.min(bot.cfg.depth, 3), time: 40 });
  const res = E.chooseMove(new E.Position(start.fen()), cfg);
  assert(legal.indexOf(res.best) >= 0, bot.name + ' plays a legal move');
});
const forcedBlunder = E.chooseMove(new E.Position(start.fen()), { depth: 1, time: 50, slack: 0, wobble: 0, blunder: 1, book: false });
assert(legal.indexOf(forcedBlunder.best) >= 0);
for (let i = 1; i < C.BOTS.length; i++) assert(C.BOTS[i].rating > C.BOTS[i - 1].rating, 'bots are ordered by rating');

// Clocks and time budgets.
assert.strictEqual(C.formatClock(65000), '1:05');
assert.strictEqual(C.formatClock(9450), '9.4');
assert.strictEqual(C.formatClock(-5), '0.0');
assert.strictEqual(C.engineBudget(0, 0, 900), 900);
assert(C.engineBudget(3000, 0, 900) <= 100);
assert(C.engineBudget(3000, 0, 900) >= 50);

// PGN: build then parse returns the same moves, tags and result; comments,
// variations and NAGs are skipped, and every move replays legally.
const sans = ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6'];
const pgn = C.buildPgn({ White: 'You', Black: 'Bot "Quoted"', Result: '1/2-1/2' }, sans, '1/2-1/2');
const parsed = C.parsePgn(pgn);
assert.deepStrictEqual(parsed.moves, sans);
assert.strictEqual(parsed.result, '1/2-1/2');
assert.strictEqual(parsed.tags.Black, 'Bot "Quoted"');
const noisy = C.parsePgn('1. e4 {best} e5 (1... c5 2. Nf3) 2. Nf3 $1 Nc6?! 3. Bb5 a6 *');
assert.deepStrictEqual(noisy.moves, ['e4', 'e5', 'Nf3', 'Nc6?!', 'Bb5', 'a6']);
const replay = new E.Position(start.fen());
noisy.moves.forEach(san => { const m = E.parseSAN(replay, san); assert(m, 'legal ' + san); replay.makeMove(m); });
assert.strictEqual(C.buildPgn({}, ['Nf6'], '*', 1).trim().split('\n').pop(), '1... Nf6 *');
console.log('ok coach: accuracy, classification, ratings, bots, clocks, PGN');
