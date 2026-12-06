'use strict';
// tools/tune.js: the weights block, the tuner's linear reading of the
// classical evaluation, and a short fit.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const A = require('../arbiter-engine');
const T = require('../tools/tune.js');

const ENGINE = path.join(__dirname, '..', 'arbiter-engine.js');
const source = fs.readFileSync(ENGINE, 'utf8');
const ep = T.readParams(source);

// The block round-trips exactly, so the tuner rewrites only the numbers.
assert.strictEqual(T.replaceParams(source, ep), source, 'formatting the weights changes the engine source');
assert.ok(ep.materialMg.length === 7 && ep.pstMg.length === 7 && ep.pstMg[1].length === 64);

// Positions from a few games of random moves.
function positions(count, seed) {
  let s = seed;
  const rnd = n => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s % n; };
  const out = [];
  while (out.length < count) {
    const pos = new A.Position('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    for (let ply = 0; ply < 120 && out.length < count; ply++) {
      const moves = pos.legalMoves();
      if (!moves.length) break;
      pos.makeMove(moves[rnd(moves.length)]);
      if (ply > 6) out.push(pos.fen());
    }
  }
  return out;
}
const fens = positions(600, 7);

// The tuner reads each position as the engine evaluates it (the engine
// rounds the king shield and the final score), with the shipped weights and
// with every weight changed, so each term is checked.
function check(engine, weights) {
  const tracer = T.Tracer(engine, weights), theta = T.flatten(weights, tracer.layout);
  let worst = 0;
  for (const fen of fens) {
    const pos = new engine.Position(fen), white = pos.side === engine.WHITE ? 1 : -1;
    const t = tracer.trace(pos, theta);
    let sum = t.fixed;
    for (let k = 0; k < t.idx.length; k++) sum += t.coef[k] * theta[t.idx[k]];
    assert.ok(Math.abs(sum - t.value) < 1e-6, 'coefficients disagree with the traced value');
    worst = Math.max(worst, Math.abs(t.value - white * engine.evaluateClassical(pos)));
  }
  return worst;
}
assert.ok(check(A, ep) <= 1, 'the tuner does not read positions as the engine evaluates them');

const L = T.layout(ep), theta = T.flatten(ep, L);
let s = 11;
for (let i = 0; i < theta.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; theta[i] += (s % 41) - 20; }
const changed = T.unflatten(theta, ep, L);
assert.deepStrictEqual(T.flatten(changed, L), Float64Array.from(theta, Math.round), 'unflatten rounds to whole centipawns');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-tune-'));
const changedEngine = path.join(dir, 'arbiter-engine.js');
fs.writeFileSync(changedEngine, T.replaceParams(source, changed));
assert.ok(check(require(changedEngine), changed) <= 1, 'a term of the tuner differs from the engine');

// A short fit on labelled positions writes weights the engine can use.
const data = path.join(dir, 'data.txt'), val = path.join(dir, 'val.txt'), out = path.join(dir, 'fitted.json');
const label = (fen, i) => fen + ' | ' + (A.evaluateClassical(new A.Position(fen)) * (fen.split(' ')[1] === 'w' ? 1 : -1) + (i % 7) * 10) + ' | ' + [0, 0.5, 1][i % 3];
fs.writeFileSync(data, fens.slice(0, 500).map(label).join('\n') + '\n');
fs.writeFileSync(val, fens.slice(500).map(label).join('\n') + '\n');
const log = execFileSync(process.execPath, [path.join(__dirname, '..', 'tools', 'tune.js'), data, '--valfile', val, '--iterations', '30', '--out', out], { encoding: 'utf8' });
// (scores of 30 pawns or more are left out)
const [, nTrain, nVal] = log.match(/(\d+) training and (\d+) validation positions/).map(Number);
assert.ok(nTrain > 450 && nTrain <= 500 && nVal > 90 && nVal <= 100, log);
assert.match(log, /best iteration \d+/);
const fitted = JSON.parse(fs.readFileSync(out, 'utf8'));
assert.deepStrictEqual(Object.keys(fitted), Object.keys(ep));
assert.ok(Object.values(fitted).flat(2).every(Number.isInteger));
assert.throws(() => T.parse(['--bogus']), /Unknown option/);
assert.throws(() => T.parse([]), /No data files/);
fs.rmSync(dir, { recursive: true, force: true });

console.log('tune: ok');
