'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const E = require('../arbiter-engine.js');
const { parse, atomicJSON } = require('../tools/train.js');
const LearningCore = require('../training.js');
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
assert.throws(() => parse(['--arena-games','3']));
assert.throws(() => parse(['--epochs','NaN']));
assert.strictEqual(parse(['--seed','0']).seed,0);
assert.strictEqual(parse([])['learning-rate'],0.0001);
assert.strictEqual(parse(['--result-weight','0.25'])['result-weight'],0.25);
assert.strictEqual(parse(['--weight-decay','0'])['weight-decay'],0);
assert.throws(() => parse(['--result-weight','1.5']));
assert.throws(() => parse(['--weight-decay','1']));
assert.throws(() => parse(['--weight-decay','-0.1']));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-platform-'));
try {
  const modelPath = path.join(dir, 'model with spaces.json');
  atomicJSON(modelPath, isolated.exportNetwork());
  const uci = spawnSync(process.execPath, [path.resolve(__dirname, '../arbiter-engine.js')], {
    input: 'uci\nsetoption name EvalFile value ' + modelPath + '\nisready\nposition startpos\ngo depth 1\nsetoption name EvalFile value <none>\nquit\n', encoding: 'utf8', timeout: 10000
  });
  assert.strictEqual(uci.status, 0, uci.stderr);
  assert(uci.stdout.includes('option name EvalFile'));
  assert(uci.stdout.includes('info string evaluation loaded ' + modelPath));
  assert(uci.stdout.includes('readyok'));
  assert(/bestmove [a-h][1-8][a-h][1-8]/.test(uci.stdout));
  assert(uci.stdout.includes('info string evaluation classical'));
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
  const output = path.join(dir, 'learning');
  const cliPath = path.resolve(__dirname, '../tools/train.js');
  const args = [cliPath,'--output',output,'--games','2','--arena-games','2','--depth','1','--movetime','2','--max-plies','12','--epochs','1'];
  for (let generation = 1; generation <= 2; generation++) {
    const cli = spawnSync(process.execPath, args, { encoding:'utf8', timeout:30000 });
    assert.strictEqual(cli.status,0,cli.stderr + cli.stdout);
    const checkpoint = JSON.parse(fs.readFileSync(path.join(output,'checkpoint.json')));
    assert.strictEqual(checkpoint.generation,generation);
    assert.strictEqual(checkpoint.champion,null,'smoke arenas cannot promote');
    assert(fs.existsSync(path.join(output,'candidate.json')));
    assert(fs.existsSync(path.join(output,'reports','generation-'+generation+'.json')));
  }
  const resume = spawnSync(process.execPath,[cliPath,'--output',output],{encoding:'utf8',timeout:30000});
  assert.strictEqual(resume.status,0,resume.stderr);
  const resumed = JSON.parse(fs.readFileSync(path.join(output,'checkpoint.json')));
  assert.strictEqual(resumed.generation,3);
  assert.strictEqual(resumed.options.selfPlayGames,2);
  assert.strictEqual(resumed.options.maxDepth,1);
  assert.strictEqual(resumed.options.moveTime,2);
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
console.log('ok platform: mate labels, isolated engines, UCI model loading, CLI checkpoints and resume');
