'use strict';
// The NNUE network format, the self-play trainer (training.js) and the
// browser Lab's worker source.
const assert = require('assert');
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const A = require('../arbiter-engine');
const LearningCore = require('../training');
const { ratingChange } = require('../tools/train.js');

function randomNet(H, NB, seed) {
  let s = seed >>> 0 || 1;
  const r = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296 * 2 - 1; };
  return A.makeNnue({ hidden: H, buckets: NB,
    inputWeights: Float32Array.from({ length: 768 * H }, () => r() * 0.15),
    hiddenBias: Float32Array.from({ length: H }, () => 0.1 + r() * 0.05),
    outputWeights: Float32Array.from({ length: NB * 2 * H }, () => r() * 0.4),
    outputBias: Float32Array.from({ length: NB }, () => r() * 0.1),
    metadata: { name: 'test' } });
}
const net = randomNet(16, 8, 5);
const fens = [
  'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  'r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9',
  'r2q1rk1/1b2bppp/p2ppn2/1p6/3NP3/1BN1B3/PPP2PPP/R2Q1RK1 b - - 0 11',
  '8/5pk1/6p1/3P4/1p3P2/1P4P1/5K2/8 w - - 0 40'
];

// Format: round trip, validation and the bucket formula.
const decoded = A.decodeNnue(net);
assert.strictEqual(decoded.hidden, 16);
assert.strictEqual(decoded.buckets, 8);
assert.deepStrictEqual(A.decodeNnue(A.makeNnue(decoded)).inputWeights, decoded.inputWeights, 'encoding is stable after one round trip');
assert.strictEqual(net.format, 'arbiter-nnue');
assert.throws(() => A.decodeNnue({ format: 'something-else' }));
for (const bad of [{ hidden: 0 }, { activation: 'relu' }, { inputs: 769 }, { outputBias: [0] }]) {
  assert.throws(() => A.loadNetwork(Object.assign({}, net, bad)), 'invalid network accepted: ' + JSON.stringify(bad));
}
assert.strictEqual(A.nnueBucket(32, 8), 7);
assert.strictEqual(A.nnueBucket(2, 8), 0);
assert.strictEqual(A.nnueBucket(17, 8), 3);

// Evaluation: colour symmetry, and incremental updates during play match a
// fresh evaluation of the same position.
A.loadNetwork(net);
assert.strictEqual(A.networkInfo().loaded, true);
function mirror(fen) {
  const [board, side, castling, ep, ...rest] = fen.split(' ');
  const swap = c => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
  return [board.split('/').reverse().map(row => row.replace(/[a-zA-Z]/g, swap)).join('/'), side === 'w' ? 'b' : 'w',
    castling === '-' ? '-' : castling.split('').map(swap).sort().join(''), ep === '-' ? '-' : ep[0] + (9 - ep[1]), ...rest].join(' ');
}
for (const fen of fens) {
  assert.strictEqual(A.evaluate(new A.Position(fen)), A.evaluate(new A.Position(mirror(fen))), 'mirrored position must score the same: ' + fen);
}
let s = 12345;
const rand = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x80000000; };
for (const fen of fens) {
  const pos = new A.Position(fen);
  for (let ply = 0; ply < 60; ply++) {
    const legal = pos.legalMoves();
    if (!legal.length) break;
    pos.makeMove(legal[Math.floor(rand() * legal.length)]);
    assert.strictEqual(A.evaluate(pos), A.evaluate(new A.Position(pos.fen())), 'incremental evaluation drifted at ' + pos.fen());
  }
}
const searched = new A.Position(fens[1]);
A.think(searched, { softNodes: 3000, hardNodes: 6000, moveTime: 60000 });
assert.strictEqual(A.evaluate(searched), A.evaluate(new A.Position(fens[1])), 'search must leave the position as it was');
A.loadNetwork(null);

// The worker source used by the browser Lab must load on its own.
const engineSource = fs.readFileSync(path.join(__dirname, '..', 'arbiter-engine.js'), 'utf8');
const core = engineSource.slice(engineSource.indexOf('function ChessCore('), engineSource.indexOf('\n\nChessCore.call(globalThis);'));
const sandbox = {};
vm.runInNewContext('var ChessCore = ' + core + ';\nChessCore(undefined, { ttBits: 12 });\n' +
  LearningCore.toString() + '\nvar L = LearningCore(self.ChessAPI, function () { var s = {}; ChessCore(s, { ttBits: 12 }); return s.ChessAPI; });',
  Object.assign(sandbox, { self: sandbox }));
assert.strictEqual(sandbox.L.version, 2);

const L = LearningCore(A, () => A.createEngine({ ttBits: 14 }));
const rng = L.createRNG(9);
rng.next();
assert.strictEqual(L.createRNG(rng.state()).next(), rng.next(), 'generator state resumes');

// Self-play: quiet positions, labelled with the game result.
const engine = A.createEngine({ ttBits: 16 });
engine.loadNetwork(net);
const game = L.selfPlayGame(engine, L.createRNG(3), { softNodes: 300, hardNodes: 1200, maxPlies: 40, randomPlies: 4 });
assert(game.positions.length > 5, 'self-play must collect positions');
assert(game.positions.every(p => p.result === game.result));
for (const p of game.positions) assert.strictEqual(new A.Position(p.fen).inCheck(new A.Position(p.fen).side), false);
assert.deepStrictEqual(L.selfPlayGame(engine, L.createRNG(3), { softNodes: 300, hardNodes: 1200, maxPlies: 40, randomPlies: 4 }).positions,
  game.positions, 'node-limited self-play is repeatable');

// Training: the trainer's loss is the engine's own evaluation, and it learns.
const trainer = L.Trainer(net);
const samples = game.positions.map(p => ({ fen: p.fen, score: p.score, result: p.result }));
const prepared = trainer.prepare(samples);
const engineLoss = samples.reduce((sum, p) => {
  const pos = new A.Position(p.fen), white = pos.side === A.WHITE;
  engine.loadNetwork(net);
  const out = engine.evaluate(pos) / 400, target = 0.75 / (1 + Math.exp(-(white ? p.score : -p.score) / 400)) + 0.25 * (white ? p.result : 1 - p.result);
  return sum + Math.pow(1 / (1 + Math.exp(-out)) - target, 2);
}, 0) / samples.length;
assert(Math.abs(trainer.loss(prepared) - engineLoss) < 2e-4, 'trainer and engine must agree: ' + trainer.loss(prepared) + ' vs ' + engineLoss);
const before = trainer.loss(prepared);
trainer.train(prepared, { epochs: 30, learningRate: 0.002, batchSize: 16, seed: 1 });
assert(trainer.loss(prepared) < before * 0.7, 'training must reduce the error');
const trained = trainer.model({ session: 1 });
assert.strictEqual(trained.metadata.session, 1);
assert.strictEqual(trained.metadata.name, 'test');
A.decodeNnue(trained);

// A residual network adds its output to the classical evaluation, and the
// trainer sees the same sum.
const residual = Object.assign({}, net, { residual: true });
A.loadNetwork(residual);
assert.strictEqual(A.networkInfo().residual, true);
for (const fen of fens) {
  const pos = new A.Position(fen);
  A.loadNetwork(net);
  const plain = A.evaluate(pos);
  A.loadNetwork(residual);
  assert(Math.abs(A.evaluate(pos) - (plain + A.evaluateClassical(pos))) < 1e-9, 'residual must add the classical evaluation');
}
assert.strictEqual(A.exportNetwork().residual, true);
assert.throws(() => A.loadNetwork(Object.assign({}, net, { residual: 'yes' })));
const residualTrainer = L.Trainer(residual);
const residualLoss = samples.reduce((sum, p) => {
  const pos = new A.Position(p.fen), white = pos.side === A.WHITE;
  const out = A.evaluate(pos) / 400, target = 0.75 / (1 + Math.exp(-(white ? p.score : -p.score) / 400)) + 0.25 * (white ? p.result : 1 - p.result);
  return sum + Math.pow(1 / (1 + Math.exp(-out)) - target, 2);
}, 0) / samples.length;
assert(Math.abs(residualTrainer.loss(residualTrainer.prepare(samples)) - residualLoss) < 2e-4, 'residual trainer and engine must agree');
assert.strictEqual(residualTrainer.model().residual, true);
A.loadNetwork(null);

// A fresh network starts as an exact copy of the classical evaluation.
const start = L.freshNetwork({ seed: 4 });
assert.strictEqual(start.residual, true);
A.loadNetwork(start);
for (const fen of fens) assert.strictEqual(A.evaluate(new A.Position(fen)), A.evaluateClassical(new A.Position(fen)));
A.loadNetwork(null);

// Test matches: paired games, a score and a margin.
const match = L.playMatch(trained, net, { pairs: 2, softNodes: 200, hardNodes: 800, maxPlies: 40, seed: 2 });
assert.strictEqual(match.games, 4);
assert.strictEqual(match.wins + match.draws + match.losses, 4);
assert(match.score >= 0 && match.score <= 1);
assert(L.eloFromScore(0.5) === 0);
assert(Math.abs(L.eloFromScore(0.75) - 190.85) < 0.1);
const summary = L.summarize([1, 0.5, 0.5, 1], 5, 3, 0);
assert.strictEqual(summary.score, 0.75);
assert(summary.margin > 0);

// Matches at equal time: the slower side searches fewer nodes. A sequential
// test stops early only on clear evidence; one pair never decides.
const timed = L.playMatch(trained, null, { pairs: 1, softNodes: 200, hardNodes: 800, maxPlies: 40, seed: 2,
  sprt: { elo0: 0, elo1: 40, alpha: 0.05, beta: 0.1, minPairs: 1 } });
assert.strictEqual(timed.games, 2);
assert(timed.speedRatio > 0 && timed.speedRatio < 20, 'speed ratio ' + timed.speedRatio);
assert(['undecided', 'not stronger', 'stronger'].includes(timed.verdict));
assert.strictEqual(L.playMatch(trained, net, { pairs: 1, softNodes: 200, hardNodes: 800, maxPlies: 20, seed: 2, equalTime: false }).speedRatio, 1);
assert.strictEqual(L.llr([0.5, 0.5, 0.5, 0.5], 0, 40) < 0, true, 'even results count against "stronger"');
assert(L.llr(new Array(20).fill(1).concat([0.5, 0.75]), 0, 40) > Math.log(0.9 / 0.05), 'twenty won pairs show the candidate is stronger');
assert(L.llr(new Array(20).fill(0).concat([0.5, 0.25]), 0, 40) < Math.log(0.1 / 0.95), 'twenty lost pairs show it is not');
assert.strictEqual(L.llr([1], 0, 40), 0, 'one pair says nothing');
assert(Math.abs(L.scoreFromElo(L.eloFromScore(0.7)) - 0.7) < 1e-9);

// A residual network's loss scale is fitted so that the classical evaluation
// alone fits the targets as well as it can; the start network then plays
// exactly like the classical evaluation and training has to beat that.
const resTrainer = L.Trainer(L.freshNetwork({ seed: 2 }));
const resPrepared = resTrainer.prepare(samples);
const at400 = resTrainer.loss(resPrepared);
assert.strictEqual(resTrainer.scaled(), false);
const fitted = resTrainer.fitScale(resPrepared);
assert(fitted > 150 && fitted < 700, 'fitted scale ' + fitted);
assert(resTrainer.loss(resPrepared) <= at400 + 1e-12, 'the fitted scale fits at least as well as 400');
const copy = L.Trainer(L.freshNetwork({ seed: 2 }));
copy.setScale(resTrainer.scale());
assert.strictEqual(copy.loss(resPrepared), resTrainer.loss(resPrepared));
const autoScaled = L.Trainer(L.freshNetwork({ seed: 2 }));
autoScaled.train(resPrepared, { epochs: 1, learningRate: 0.0001, batchSize: 16, seed: 1 });
assert.strictEqual(autoScaled.scaled(), true, 'the first training call fits the scale of a residual network');

// The end of a session: held-out games decide whether a match is played.
const sessionGames = [3, 4, 5, 6].map(seedValue => L.selfPlayGame(engine, L.createRNG(seedValue), { softNodes: 200, hardNodes: 800, maxPlies: 30, randomPlies: 4 }).positions);
const sessionStart = L.freshNetwork({ seed: 5 });
const ended = L.finishSession({ trainer: L.Trainer(sessionStart), start: sessionStart, champion: null,
  fresh: [].concat(sessionGames[0], sessionGames[1], sessionGames[2]), heldOut: sessionGames[3], seed: 1,
  match: { pairs: 1, softNodes: 150, hardNodes: 600, maxPlies: 30, seed: 1, sprt: { elo0: 0, elo1: 40, minPairs: 8 } } });
assert.strictEqual(typeof ended.startLoss, 'number');
assert(ended.loss <= ended.startLoss, 'the candidate is the pass that best predicts the held-out games');
assert.strictEqual(ended.kept, false, 'one pair cannot show a network is stronger');
if (ended.loss < ended.startLoss) assert.strictEqual(ended.match.verdict, 'undecided');
else assert.strictEqual(ended.match, null);
A.decodeNnue(ended.candidate);
const noHeld = L.finishSession({ trainer: L.Trainer(sessionStart), start: sessionStart, champion: null, fresh: sessionGames[0], heldOut: [] });
assert.strictEqual(noHeld.reason, 'no held-out games');
assert.strictEqual(noHeld.match, null);

// Rating changes are shrunk by the match's uncertainty, and never negative
// for a kept network.
assert.strictEqual(ratingChange({ elo: 100, margin: 400 }), 2);
assert.strictEqual(ratingChange({ elo: 40, margin: 20 }), 36);
assert.strictEqual(ratingChange({ elo: 300, margin: 10 }), 50);
assert.strictEqual(ratingChange({ elo: -20, margin: 50 }), 0);

// The built-in network, when present, is valid and carries a rating.
const builtIn = path.join(__dirname, '..', 'arbiter-nnue.json');
if (fs.existsSync(builtIn)) {
  const model = JSON.parse(fs.readFileSync(builtIn, 'utf8'));
  A.decodeNnue(model);
  assert.strictEqual(typeof model.metadata.rating, 'number');
}

console.log('training tests passed');
