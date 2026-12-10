'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const E = require('../arbiter-engine.js');
const { parse } = require('../tools/train.js');
const mate = new E.Position('7k/8/5KQ1/8/8/8/8/8 w - - 99 1');
let result = E.think(mate, { maxDepth: 2, moveTime: 500 });
assert.strictEqual(E.toSAN(mate, result.best), 'Qg7#', 'checkmate takes precedence over fifty-move draw');
assert(result.score > E.MATE - 10);
const terminal = new E.Position('7k/6Q1/6K1/8/8/8/8/8 b - - 100 1');
result = E.think(terminal, { maxDepth: 2, moveTime: 100 });
assert.strictEqual(result.best, 0);
assert.strictEqual(result.score, -E.MATE);
const forced = new E.Position('7k/8/6K1/8/8/8/8/Q7 b - - 0 1');
assert.strictEqual(forced.legalMoves().length, 1);
result = E.think(forced, { maxDepth: 1, moveTime: 200 });
assert.notStrictEqual(result.score, 0, 'forced moves still need a search score for training');
const isolated = E.createEngine();
isolated.loadNetwork(isolated.createNetwork({hidden:2}));
assert.strictEqual(E.networkInfo().loaded, false);
assert.strictEqual(isolated.networkInfo().loaded, true);
assert.throws(() => parse(['--sessions','0']));
assert.throws(() => parse(['--positions','NaN']));
assert.throws(() => parse(['--games','2']));
assert.strictEqual(parse(['--seed','0']).seed,0);
assert.strictEqual(parse([]).positions,20000);
assert.strictEqual(parse(['--out','x']).out,'x');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-platform-'));
try {
  const modelPath = path.join(dir, 'model with spaces.json');
  fs.writeFileSync(modelPath, JSON.stringify(isolated.exportNetwork()));
  const uci = spawnSync(process.execPath, [path.resolve(__dirname, '../arbiter-engine.js')], {
    input: 'uci\nsetoption name EvalFile value ' + modelPath + '\nisready\nposition startpos\ngo depth 1\nsetoption name EvalFile value <none>\nquit\n', encoding: 'utf8', timeout: 10000
  });
  assert.strictEqual(uci.status, 0, uci.stderr);
  assert(uci.stdout.includes('option name EvalFile type string default built-in'));
  assert(uci.stdout.includes('info string evaluation loaded ' + modelPath));
  assert(uci.stdout.includes('readyok'));
  assert(/bestmove [a-h][1-8][a-h][1-8]/.test(uci.stdout));
  assert(uci.stdout.includes('info string evaluation classical'));
  // The training CLI: a session, then a second run continuing from the saved state.
  const H = 8, tiny = E.makeNnue({ hidden: H, buckets: 2, inputWeights: Float32Array.from({ length: 768 * H }, (_, i) => Math.sin(i) * 0.1),
    hiddenBias: new Float32Array(H).fill(0.1), outputWeights: Float32Array.from({ length: 4 * H }, (_, i) => Math.cos(i) * 0.2), outputBias: [0, 0] });
  const tinyPath = path.join(dir, 'tiny.json'), output = path.join(dir, 'learning');
  fs.writeFileSync(tinyPath, JSON.stringify(tiny));
  const cliPath = path.resolve(__dirname, '../tools/train.js');
  const args = [cliPath, '--net', tinyPath, '--out', output, '--positions', '200', '--pairs', '1', '--soft-nodes', '200', '--hard-nodes', '800', '--seed', '3'];
  for (let run = 1; run <= 2; run++) {
    const cli = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(cli.status, 0, cli.stderr + cli.stdout);
    const state = JSON.parse(fs.readFileSync(path.join(output, 'state.json')));
    assert.strictEqual(state.sessions.length, run);
    const last = state.sessions[run - 1];
    assert(last.positions >= 200);
    assert(typeof last.loss === 'number' && typeof last.startLoss === 'number', 'a session checks itself on held-out games');
    // A test match is played only when the held-out games improved.
    if (last.loss < last.startLoss) assert.strictEqual(last.match.games, 2);
    else assert.strictEqual(last.match, null);
    assert.strictEqual(last.kept, false, 'one pair of games cannot show a network is stronger');
    assert.strictEqual(fs.existsSync(path.join(output, 'network.json')), state.generation > 0);
  }
  const bad = spawnSync(process.execPath, [cliPath, '--net', modelPath, '--out', path.join(dir, 'bad')], { encoding: 'utf8', timeout: 10000 });
  assert.notStrictEqual(bad.status, 0, 'the CLI trains NNUE networks only');
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
console.log('ok platform: mate labels, isolated engines, UCI model loading, training CLI sessions and resume');
// Timed UCI checks run last: the synchronous checks above would hold up their timers.
// The search runs on its own thread: isready and stop must answer during `go infinite`.
const live = require('child_process').spawn(process.execPath, [path.resolve(__dirname, '../arbiter-engine.js')]);
let liveOut = '';
live.stdout.on('data', chunk => { liveOut += chunk; });
live.stdin.write('uci\nposition startpos\ngo infinite\n');
setTimeout(() => live.stdin.write('isready\n'), 300);
setTimeout(() => live.stdin.write('stop\n'), 600);
setTimeout(() => live.stdin.end('quit\n'), 900);
const liveTimer = setTimeout(() => { live.kill(); }, 8000);
live.on('exit', code => {
  clearTimeout(liveTimer);
  assert.strictEqual(code, 0, 'quit must end the engine after stop');
  assert(/readyok[\s\S]*bestmove [a-h][1-8][a-h][1-8]/.test(liveOut), 'isready then bestmove during an infinite search: ' + liveOut.slice(-200));
  console.log('ok platform: UCI stop/isready during infinite search');
});
// `go ponder` searches without a limit; after ponderhit the normal clock applies.
const ponder = require('child_process').spawn(process.execPath, [path.resolve(__dirname, '../arbiter-engine.js')]);
let ponderOut = '', hitAt = 0;
ponder.stdout.on('data', chunk => {
  ponderOut += chunk;
  if (hitAt && /bestmove/.test(ponderOut) && !ponder.answered) { ponder.answered = Date.now() - hitAt; ponder.stdin.end('quit\n'); }
});
ponder.stdin.write('uci\nposition startpos moves e2e4\ngo ponder wtime 9000 btime 9000\n');
setTimeout(() => {
  assert(!/bestmove/.test(ponderOut), 'no bestmove while pondering');
  hitAt = Date.now(); ponder.stdin.write('ponderhit\n');
}, 700);
const ponderTimer = setTimeout(() => { ponder.kill(); }, 8000);
ponder.on('exit', code => {
  clearTimeout(ponderTimer);
  assert.strictEqual(code, 0, 'ponder search must end after ponderhit: ' + ponderOut.slice(-200));
  assert(ponder.answered > 100 && ponder.answered < 3000, 'bestmove follows ponderhit within the move budget: ' + ponder.answered);
  console.log('ok platform: go ponder and ponderhit');
});
// A clock (wtime/btime) gives a soft and a hard limit: with 3 s left and no
// increment the move must come well inside the hard limit (30% of the clock).
const clock = require('child_process').spawn(process.execPath, [path.resolve(__dirname, '../arbiter-engine.js')]);
let clockOut = '', clockAt = 0;
clock.stdout.on('data', chunk => {
  clockOut += chunk;
  if (!clockAt && /readyok/.test(clockOut)) { clockAt = Date.now(); clock.stdin.write('position startpos moves e2e4\ngo wtime 3000 btime 3000\n'); }
  if (clockAt && /bestmove/.test(clockOut) && !clock.answered) { clock.answered = Date.now() - clockAt; clock.stdin.end('quit\n'); }
});
clock.stdin.write('uci\nsetoption name Move Overhead value 50\nisready\n');
const clockTimer = setTimeout(() => { clock.kill(); }, 8000);
clock.on('exit', code => {
  clearTimeout(clockTimer);
  assert.strictEqual(code, 0, 'clock search must end: ' + clockOut.slice(-200));
  assert(/option name Move Overhead type spin default 30/.test(clockOut), 'Move Overhead option advertised');
  assert(clock.answered > 0 && clock.answered < 1200, 'bestmove inside the hard limit for 3 s left: ' + clock.answered);
  console.log('ok platform: clock time limits and Move Overhead');
});
