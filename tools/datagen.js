#!/usr/bin/env node
/* Generate training positions from Arbiter's own games.

   Each worker plays games against itself from a few random opening moves,
   searching a fixed number of nodes per move. Quiet positions (not in check,
   best move not a capture or promotion) are written with the search score and
   the game result, one per line:

     <FEN> | <score in centipawns, White's view> | <result: 1, 0.5 or 0>

     node tools/datagen.js --out data/run1 --jobs 4 --positions 2000000
     node tools/datagen.js --out data/run2 --model arbiter-nnue.json

   Options: --jobs N worker processes (default: CPUs), --positions N in total
   (default: run until stopped), --soft-nodes N (default 5000) and
   --hard-nodes N (default 20000) per move, --random-plies N (default 8),
   --seed N, --model FILE (a network to search with). Each worker writes
   its own file, so runs can be stopped and restarted at any time. */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { fork } = require('child_process');

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function args(argv) {
  const out = { out: null, jobs: os.cpus().length, positions: 0, softNodes: 5000, hardNodes: 20000, randomPlies: 8, seed: 1, model: null, worker: -1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--out') { out.out = v; i++; }
    else if (a === '--jobs') { out.jobs = +v; i++; }
    else if (a === '--positions') { out.positions = +v; i++; }
    else if (a === '--soft-nodes') { out.softNodes = +v; i++; }
    else if (a === '--hard-nodes') { out.hardNodes = +v; i++; }
    else if (a === '--random-plies') { out.randomPlies = +v; i++; }
    else if (a === '--seed') { out.seed = +v; i++; }
    else if (a === '--model') { out.model = v; i++; }
    else if (a === '--worker') { out.worker = +v; i++; }
    else if (a === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
    else throw new Error('Unknown option ' + a);
  }
  if (!out.out) throw new Error('Give --out <directory>');
  return out;
}

function random(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296; };
}

function worker(opts) {
  const A = require(path.join(__dirname, '..', 'arbiter-engine.js'));
  const E = A.createEngine({ ttBits: 18 });
  if (opts.model) E.loadNetwork(JSON.parse(fs.readFileSync(opts.model, 'utf8')));
  const rand = random(opts.seed * 7919 + opts.worker * 104729 + Date.now());
  const file = path.join(opts.out, 'worker-' + opts.worker + '-' + Date.now().toString(36) + '.txt');
  const limits = { softNodes: opts.softNodes, hardNodes: opts.hardNodes, moveTime: 600000 };
  let total = 0;
  for (;;) {
    E.clearTT();
    const pos = new E.Position(START);
    let ok = true;
    for (let i = 0; i < opts.randomPlies; i++) {
      const legal = pos.legalMoves();
      if (!legal.length) { ok = false; break; }
      pos.makeMove(legal[Math.floor(rand() * legal.length)]);
    }
    if (!ok || E.gameStatus(pos).over) continue;
    // Skip openings that are already lost for one side.
    if (Math.abs(E.think(pos, limits).score) > 300) continue;

    const records = [];
    let result = null, ply = 0, winSide = 0, winStreak = 0, drawStreak = 0;
    for (;;) {
      const status = E.gameStatus(pos);
      if (status.over) { result = status.result; break; }
      if (ply >= 400) { result = '1/2-1/2'; break; }
      const res = E.think(pos, limits);
      if (!res.best) { result = '1/2-1/2'; break; }
      const white = pos.side === E.WHITE ? res.score : -res.score;
      const quiet = !E.mCap(res.best) && !E.mPromo(res.best) && !E.mEp(res.best);
      if (quiet && !pos.inCheck(pos.side) && Math.abs(res.score) < 3000) records.push(pos.fen() + ' | ' + Math.round(white));
      // Adjudicate clear wins and dead draws to save time.
      const side = white >= 1000 ? 1 : white <= -1000 ? -1 : 0;
      winStreak = side && side === winSide ? winStreak + 1 : side ? 1 : 0;
      winSide = side;
      if (winStreak >= 8) { result = side > 0 ? '1-0' : '0-1'; break; }
      drawStreak = ply >= 120 && Math.abs(white) <= 10 ? drawStreak + 1 : 0;
      if (drawStreak >= 20) { result = '1/2-1/2'; break; }
      pos.makeMove(res.best);
      ply++;
    }
    const value = result === '1-0' ? '1' : result === '0-1' ? '0' : '0.5';
    if (records.length) fs.appendFileSync(file, records.map(r => r + ' | ' + value).join('\n') + '\n');
    total += records.length;
    process.send({ positions: records.length });
  }
}

function main() {
  const opts = args(process.argv.slice(2));
  if (opts.worker >= 0) return worker(opts);
  fs.mkdirSync(opts.out, { recursive: true });
  const started = Date.now();
  let total = 0, games = 0, lastReport = 0;
  const children = [];
  for (let w = 0; w < opts.jobs; w++) {
    const childArgs = ['--worker', String(w), '--out', opts.out, '--soft-nodes', String(opts.softNodes),
      '--hard-nodes', String(opts.hardNodes), '--random-plies', String(opts.randomPlies), '--seed', String(opts.seed)];
    if (opts.model) childArgs.push('--model', opts.model);
    const child = fork(__filename, childArgs);
    child.on('message', msg => {
      total += msg.positions; games++;
      const now = Date.now();
      if (now - lastReport > 30000) {
        lastReport = now;
        const rate = total / ((now - started) / 1000);
        console.log(`${new Date().toISOString().slice(11, 19)} games ${games} positions ${total} (${rate.toFixed(0)}/s)`);
      }
      if (opts.positions && total >= opts.positions) { children.forEach(c => c.kill()); console.log('done: ' + total + ' positions'); process.exit(0); }
    });
    children.push(child);
  }
  const stop = () => { children.forEach(c => c.kill()); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

main();
