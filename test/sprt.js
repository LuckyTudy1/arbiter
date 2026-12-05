'use strict';
// SPRT statistics and a short engine-vs-engine integration run.
const assert = require('assert');
const path = require('path');
const { sprt, eloEstimate, pentanomialStats, expectedScore, runSprt, parseArgs } = require('../tools/sprt.js');

assert(Math.abs(expectedScore(0) - 0.5) < 1e-12);
assert(expectedScore(100) > 0.6 && expectedScore(-100) < 0.4);
const even = [10, 40, 100, 40, 10];
assert(Math.abs(pentanomialStats(even).mean - 0.5) < 1e-12, 'a symmetric pentanomial scores 50%');
assert(Math.abs(eloEstimate(even).elo) < 1e-9);
assert(eloEstimate(even).interval95[0] < 0 && eloEstimate(even).interval95[1] > 0);

// Strong evidence for and against a +10 Elo improvement.
const better = [10, 60, 400, 260, 70], worse = better.slice().reverse();
assert.strictEqual(sprt(better, 0, 10, 0.05, 0.05).decision, 'H1');
assert.strictEqual(sprt(worse, 0, 10, 0.05, 0.05).decision, 'H0');
assert.strictEqual(sprt([0, 0, 0, 0, 0], 0, 10, 0.05, 0.05).decision, null);
// A couple of lucky pairs never decide a test.
assert.strictEqual(sprt([0, 0, 0, 0, 3], 0, 10, 0.05, 0.05, 50).decision, null);
assert(sprt(better, 0, 10, 0.05, 0.05).upper > 2.9 && sprt(better, 0, 10, 0.05, 0.05).lower < -2.9);

const parsed = parseArgs(['--base-ref', 'HEAD', '--new-option', 'EvalFile=a b.json', '--elo1', '5']);
assert.deepStrictEqual(parsed.newOptions, [['EvalFile', 'a b.json']]);
assert.strictEqual(parsed.elo1, 5);
assert.throws(() => parseArgs(['--new-option', 'novalue']), /Name=Value/);

const engine = path.resolve(__dirname, '../arbiter-engine.js');
runSprt({ newEngine: engine, baseEngine: engine, moveTime: 5, maxPairs: 2, concurrency: 1, maxPlies: 12 }).then(report => {
  assert.strictEqual(report.result.pairs, 2);
  assert.strictEqual(report.games.length, 4);
  assert.strictEqual(report.result.decision, 'inconclusive');
  assert.deepStrictEqual(report.games[0].opening, report.games[1].opening, 'each opening is played with both colours');
  assert.notStrictEqual(report.games[0].newColour, report.games[1].newColour);
  assert.strictEqual(report.result.pentanomial.reduce((a, b) => a + b, 0), 2);
  console.log('ok   sprt: pentanomial statistics, decisions, options and paired engine games');
}).catch(error => { console.error(error); process.exitCode = 1; });
