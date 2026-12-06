#!/usr/bin/env node
/* Train Arbiter's network by self-play, as the browser Lab does.

     npm run train
     npm run train -- --sessions 10 --out .arbiter-training

   Each session plays Arbiter against itself with the current network, learns
   from the games, then plays a test match against the current network. The
   new network is kept only if it scores more than half the points; its
   estimated rating moves by the match result, shrunk to allow for luck.

   Options: --net FILE (the network to start from; default arbiter-nnue.json),
   --out DIR (default .arbiter-training), --sessions N (default 1),
   --positions N per session (default 20000), --pairs N test-match pairs
   (default 20), --soft-nodes N and --hard-nodes N per self-play move
   (default 3000 and 12000; test games search half as many), --seed N.

   The current network is OUT/network.json and the history OUT/state.json; a
   run continues from them. For large runs, generate data with
   tools/datagen.js and train with tools/nnue/train.c instead (docs/TRAINING.md). */
'use strict';
const fs = require('fs');
const path = require('path');
const A = require('../arbiter-engine.js');
const LearningCore = require('../training.js');

function parse(argv) {
  const opts = { net: path.join(__dirname, '..', 'arbiter-nnue.json'), out: '.arbiter-training', sessions: 1, positions: 20000,
    pairs: 20, softNodes: 3000, hardNodes: 12000, seed: Date.now() >>> 0 };
  const names = { '--net': 'net', '--out': 'out', '--sessions': 'sessions', '--positions': 'positions', '--pairs': 'pairs',
    '--soft-nodes': 'softNodes', '--hard-nodes': 'hardNodes', '--seed': 'seed' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n\/\* ?/, '')); process.exit(0); }
    const key = names[argv[i]];
    if (!key) throw new Error('Unknown option ' + argv[i]);
    const value = argv[++i];
    if (value === undefined) throw new Error('Missing value for ' + argv[i - 1]);
    if (key === 'net' || key === 'out') opts[key] = value;
    else {
      opts[key] = Number(value);
      if (!Number.isInteger(opts[key]) || opts[key] < (key === 'seed' ? 0 : 1)) throw new Error('Invalid ' + argv[i - 1]);
    }
  }
  return opts;
}

function writeJSON(file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value) + '\n');
  fs.renameSync(file + '.tmp', file);
}

// Rating change for a kept network: the match result shrunk toward zero by
// its uncertainty, at most 50 points (the same rule as the browser Lab).
function ratingChange(match) {
  const sd = Math.max(1, match.margin / 1.96), shrink = 900 / (900 + sd * sd);
  return Math.max(0, Math.min(50, Math.round(match.elo * shrink)));
}

function main() {
  const opts = parse(process.argv.slice(2));
  fs.mkdirSync(opts.out, { recursive: true });
  const netFile = path.join(opts.out, 'network.json'), stateFile = path.join(opts.out, 'state.json');
  let state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
  // The network that plays now (null: the classical evaluation). Training
  // starts from it, or from a network that begins as a copy of the classical
  // evaluation.
  const source = fs.existsSync(netFile) ? netFile : fs.existsSync(opts.net) ? opts.net : null;
  let model = source ? JSON.parse(fs.readFileSync(source, 'utf8')) : null;
  if (model) A.decodeNnue(model);   // throws unless it is an Arbiter network
  if (!state) state = { version: 2, rating: (model && model.metadata && model.metadata.rating) || 2500, generation: 0, sessions: [] };
  console.log('Starting from ' + (source || 'the classical evaluation') + ', estimated rating ' + state.rating);

  const engine = A.createEngine({ ttBits: 18 });
  const L = LearningCore(engine, () => A.createEngine({ ttBits: 16 }));
  for (let session = 0; session < opts.sessions; session++) {
    const start = model || L.freshNetwork({ seed: opts.seed });
    const rng = L.createRNG(opts.seed + session * 7919), trainer = L.Trainer(start), positions = [];
    const started = Date.now();
    let games = 0, learned = 0;
    engine.loadNetwork(start);
    while (positions.length < opts.positions) {
      const game = L.selfPlayGame(engine, rng, { softNodes: opts.softNodes, hardNodes: opts.hardNodes });
      games++;
      positions.push(...game.positions);
      if (positions.length - learned >= 4000) {
        const r = trainer.train(trainer.prepare(positions.slice(learned)), { epochs: 1, learningRate: 0.0002, batchSize: 512, seed: games });
        learned = positions.length;
        engine.loadNetwork(trainer.model());
        process.stdout.write(`\rsession ${state.generation + 1}: ${games} games, ${positions.length} positions, error ${r.loss.toFixed(5)}   `);
      }
    }
    trainer.train(trainer.prepare(positions), { epochs: 2, learningRate: 0.0002, batchSize: 512, seed: games });
    const candidate = trainer.model({ session: Date.now() });
    process.stdout.write(`\nself-play took ${((Date.now() - started) / 60000).toFixed(1)} min; testing...\n`);
    const match = L.playMatch(candidate, model, { pairs: opts.pairs, softNodes: Math.ceil(opts.softNodes / 2), hardNodes: Math.ceil(opts.hardNodes / 2), seed: opts.seed + session },
      p => process.stdout.write(`\r  game ${p.games}/${p.total}: +${p.wins} =${p.draws} -${p.losses}   `));
    const kept = match.score > 0.5, change = kept ? ratingChange(match) : 0;
    console.log(`\n  score ${(match.score * 100).toFixed(1)}%, ${match.elo >= 0 ? '+' : ''}${match.elo} ±${match.margin} Elo: ` +
      (kept ? `kept, rating +${change}` : 'not kept'));
    if (kept) {
      model = candidate;
      state.rating += change;
      state.generation++;
      model.metadata = Object.assign({}, model.metadata, { rating: state.rating });
      writeJSON(netFile, model);
    }
    state.sessions.push({ date: new Date().toISOString(), positions: positions.length, games, kept, match, rating: state.rating });
    writeJSON(stateFile, state);
  }
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exit(1); }
}
module.exports = { parse, ratingChange };
