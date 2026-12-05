#!/usr/bin/env node
/* Calibrate the "played like" rating shown in game review.

   The bots play each other (each bot against itself and its neighbours in
   strength), every game is reviewed the way the browser app reviews it, and
   each side's review statistics are recorded with that bot's nominal rating.
   Fitting rating against accuracy on this data puts "played like" on the same
   scale as the bots and the player rating.

     node tools/calibrate-played-like.js --games 6 --jobs 4 --out calib.json
     node tools/calibrate-played-like.js --fit calib.json

   Options: --games N per pairing (default 6), --jobs N processes (default 4),
   --review-ms N per position (default 600, the app's "standard" depth),
   --max-plies N (default 240, adjudicated as a draw), --bots id,id (subset). */
'use strict';
const path = require('path');
const fs = require('fs');
const { fork } = require('child_process');

const root = path.join(__dirname, '..');
const C = require(path.join(root, 'web', 'coach.js'));

function args(argv) {
  const out = { games: 6, jobs: 4, reviewMs: 600, maxPlies: 240, out: null, fit: null, bots: null, worker: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--games') { out.games = +v; i++; }
    else if (a === '--jobs') { out.jobs = +v; i++; }
    else if (a === '--review-ms') { out.reviewMs = +v; i++; }
    else if (a === '--max-plies') { out.maxPlies = +v; i++; }
    else if (a === '--out') { out.out = v; i++; }
    else if (a === '--fit') { out.fit = v; i++; }
    else if (a === '--bots') { out.bots = v.split(','); i++; }
    else if (a === '--worker') out.worker = true;
    else throw new Error('Unknown option ' + a);
  }
  return out;
}

/* ---------- one game and its review (runs in a worker process) ---------- */
function playAndReview(white, black, opts) {
  const A = require(path.join(root, 'arbiter-engine.js'));
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const uciOf = m => A.sqToAlg(A.mFrom(m)) + A.sqToAlg(A.mTo(m)) + (A.mPromo(m) ? ' pnbrqk'[A.mPromo(m)] : '');
  const pos = new A.Position(START);
  const moves = [];
  let status = A.gameStatus(pos), result = null;
  while (!status.over && moves.length < opts.maxPlies) {
    const bot = pos.side === A.WHITE ? white : black;
    const res = A.chooseMove(pos, Object.assign({}, bot.cfg));
    if (!res.best) break;
    moves.push(uciOf(res.best));
    pos.makeMove(res.best);
    status = A.gameStatus(pos);
  }
  result = status.over ? status.result : '1/2-1/2';

  // Review: the same search, accuracy and move limits as the app's review
  // (accuracy does not depend on the extra Great/Brilliant search).
  const replay = new A.Position(START), evals = [];
  const positions = [];
  for (let ply = 0; ply <= moves.length; ply++) {
    positions.push(replay.fen());
    const st = A.gameStatus(replay);
    if (st.over) evals[ply] = { score: st.reason === 'checkmate' ? -A.MATE : 0, best: null };
    else {
      // Rebuild from the start so the search sees the game's repetition history.
      const p = new A.Position(START);
      for (let i = 0; i < ply; i++) p.makeMove(findMove(A, p, moves[i], uciOf));
      const res = A.think(p, { maxDepth: 30, moveTime: opts.reviewMs });
      evals[ply] = { score: res.score, best: res.best ? uciOf(res.best) : null };
    }
    if (ply < moves.length) replay.makeMove(findMove(A, replay, moves[ply], uciOf));
  }
  const sides = { w: [], b: [] };
  const walk = new A.Position(START);
  for (let ply = 0; ply < moves.length; ply++) {
    const uci = moves[ply], mover = walk.side === A.WHITE ? 'w' : 'b';
    const book = ply < 24 && A.bookMoves(walk).some(b => uciOf(b) === uci);
    const before = evals[ply], after = evals[ply + 1];
    const v = C.classifyMove({ bestScore: before.score, playedScore: -after.score, isBest: before.best === uci, book: book,
      legalCount: walk.legalMoves().length, rating: (mover === 'w' ? white : black).rating });
    sides[mover].push({ cls: v.cls, accuracy: v.accuracy, drop: v.drop,
      cpl: Math.max(0, Math.min(1000, before.score - (before.best === uci ? before.score : -after.score))) });
    walk.makeMove(findMove(A, walk, uci, uciOf));
  }
  const summary = C.summarize(sides.w.map(m => Object.assign({ color: 'w' }, m)).concat(sides.b.map(m => Object.assign({ color: 'b' }, m))));
  const score = result === '1-0' ? 1 : result === '0-1' ? 0 : 0.5;
  function sideStats(color, bot, opp, s) {
    const list = sides[color].filter(m => m.cls !== 'book');
    const counts = summary[color].counts;
    return { bot: bot.id, rating: bot.rating, opponent: opp.rating, score: s, moves: list.length,
      accuracy: summary[color].accuracy, acpl: list.length ? list.reduce((t, m) => t + m.cpl, 0) / list.length : null,
      blunders: counts.blunder + counts.miss, mistakes: counts.mistake, inaccuracies: counts.inaccuracy };
  }
  return { white: white.id, black: black.id, result, plies: moves.length,
    sides: [sideStats('w', white, black, score), sideStats('b', black, white, 1 - score)] };
}
function findMove(A, pos, uci, uciOf) {
  const legal = pos.legalMoves();
  for (let i = 0; i < legal.length; i++) if (uciOf(legal[i]) === uci) return legal[i];
  throw new Error('illegal move ' + uci);
}

/* ---------- fit ---------- */
// Solve the linear system A x = b (Gaussian elimination with pivoting).
function solve(A, b) {
  const n = b.length, M = A.map((row, i) => row.concat([b[i]]));
  for (let i = 0; i < n; i++) {
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    [M[i], M[p]] = [M[p], M[i]];
    for (let r = i + 1; r < n; r++) { const f = M[r][i] / M[i][i]; for (let c = i; c <= n; c++) M[r][c] -= f * M[i][c]; }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let t = M[i][n]; for (let c = i + 1; c < n; c++) t -= M[i][c] * x[c]; x[i] = t / M[i][i]; }
  return x;
}
// Piecewise-linear "hat" weights of x on the knots (flat outside them).
function hats(knots, x) {
  const n = knots.length, out = new Array(n).fill(0);
  if (x <= knots[0]) { out[0] = 1; return out; }
  if (x >= knots[n - 1]) { out[n - 1] = 1; return out; }
  let i = 1; while (x > knots[i]) i++;
  const t = (x - knots[i - 1]) / (knots[i] - knots[i - 1]);
  out[i - 1] = 1 - t; out[i] = t;
  return out;
}
// Make values non-decreasing (pool adjacent violators).
function monotone(values) {
  const blocks = values.map(v => ({ sum: v, n: 1 }));
  for (let i = 0; i < blocks.length - 1;) {
    if (blocks[i].sum / blocks[i].n > blocks[i + 1].sum / blocks[i + 1].n) {
      blocks[i].sum += blocks[i + 1].sum; blocks[i].n += blocks[i + 1].n; blocks.splice(i + 1, 1);
      if (i > 0) i--;
    } else i++;
  }
  return blocks.flatMap(b => new Array(b.n).fill(b.sum / b.n));
}
// Fit "played like" = center + w * (curve(accuracy) - center), where
// w = moves / (moves + shrink) and curve is piecewise linear on fixed
// accuracy knots. The fit balances two aims, half each (BALANCE):
//  - each game's estimate close to the bot's rating (least squares), which on
//    its own pulls every estimate toward the middle, because one game's
//    accuracy says little;
//  - each bot's average estimate equal to its rating, so that playing like a
//    1000 shows about 1000 on average.
// Every bot weighs the same, a little smoothing keeps the curve from chasing
// noise, and the curve is made non-decreasing.
const KNOTS = [35, 50, 60, 70, 78, 84, 89, 93, 96, 98.5], BALANCE = 0.5;
function fitPlayedLike(samples, center, shrink) {
  const perBot = {};
  samples.forEach(s => { perBot[s.bot] = (perBot[s.bot] || 0) + 1; });
  const n = KNOTS.length, A = Array.from({ length: n }, () => new Array(n).fill(0)), b = new Array(n).fill(0);
  const add = (row, target, weight) => {
    for (let i = 0; i < n; i++) { b[i] += weight * row[i] * target; for (let j = 0; j < n; j++) A[i][j] += weight * row[i] * row[j]; }
  };
  const bots = Object.keys(perBot), total = bots.length;
  samples.forEach(s => {
    const w = s.moves / (s.moves + shrink);
    add(hats(KNOTS, s.accuracy).map(h => h * w), s.rating - center * (1 - w), (1 - BALANCE) / perBot[s.bot]);
  });
  bots.forEach(bot => {
    const list = samples.filter(s => s.bot === bot), row = new Array(n).fill(0);
    let offset = 0;
    list.forEach(s => {
      const w = s.moves / (s.moves + shrink);
      hats(KNOTS, s.accuracy).forEach((h, i) => { row[i] += h * w / list.length; });
      offset += center * (1 - w) / list.length;
    });
    add(row, list[0].rating - offset, BALANCE);
  });
  const smooth = 0.02 * total;
  for (let i = 1; i < n - 1; i++) {
    const d = { [i - 1]: 1, [i]: -2, [i + 1]: 1 };
    for (const p in d) for (const q in d) A[p][q] += smooth * d[p] * d[q];
  }
  const values = monotone(solve(A, b));
  let err = 0;
  const sums = {};
  samples.forEach(s => {
    const w = s.moves / (s.moves + shrink), curve = hats(KNOTS, s.accuracy).reduce((t, h, i) => t + h * values[i], 0);
    const estimate = center + w * (curve - center), e = estimate - s.rating;
    err += e * e / perBot[s.bot];
    sums[s.bot] = (sums[s.bot] || 0) + estimate;
  });
  const means = {};
  bots.forEach(bot => { means[bot] = sums[bot] / perBot[bot]; });
  return { values, means, rmse: Math.sqrt(err / total) };
}
function report(samples) {
  const usable = samples.filter(s => s.accuracy !== null && s.moves >= C.PLAYED_LIKE.minMoves);
  const byBot = {};
  usable.forEach(s => { (byBot[s.bot] = byBot[s.bot] || []).push(s); });
  console.log('bot        rating  n   accuracy (mean ± sd)  median   acpl   played like (current model, mean)');
  C.BOTS.forEach(b => {
    const list = byBot[b.id]; if (!list) return;
    const acc = list.map(s => s.accuracy).sort((x, y) => x - y), mean = acc.reduce((t, a) => t + a, 0) / acc.length;
    const sd = Math.sqrt(acc.reduce((t, a) => t + (a - mean) * (a - mean), 0) / Math.max(1, acc.length - 1));
    const acpl = list.reduce((t, s) => t + s.acpl, 0) / list.length;
    const est = list.map(s => C.playedLike({ accuracy: s.accuracy, moves: s.moves }));
    console.log(b.id.padEnd(10), String(b.rating).padStart(6), String(list.length).padStart(3),
      ('  ' + mean.toFixed(1) + ' ± ' + sd.toFixed(1)).padEnd(21), acc[acc.length >> 1].toFixed(1).padStart(6), acpl.toFixed(0).padStart(6), '  ',
      (est.reduce((t, a) => t + a, 0) / est.length).toFixed(0));
  });
  // Choose how strongly short games are pulled to the centre.
  const center = C.PLAYED_LIKE.center;
  let best = null;
  [0, 2, 4, 6, 10, 15, 20, 30].forEach(shrink => {
    const fit = fitPlayedLike(usable, center, shrink);
    console.log('shrink ' + String(shrink).padStart(2) + ': rmse ' + fit.rmse.toFixed(0) + ', mean estimate per bot ' +
      C.BOTS.filter(bot => fit.means[bot.id] !== undefined).map(bot => bot.id + ' ' + fit.means[bot.id].toFixed(0)).join(', '));
    if (!best || fit.rmse < best.rmse) best = Object.assign({ shrink }, fit);
  });
  const knots = KNOTS.map((k, i) => [k, Math.round(best.values[i] / 25) * 25]);
  console.log('\nsuggested PLAYED_LIKE: shrink ' + best.shrink + ', knots ' + JSON.stringify(knots));
}

/* ---------- driver ---------- */
async function main() {
  const opts = args(process.argv.slice(2));
  if (opts.worker) {
    process.on('message', job => {
      const white = C.botById(job.white), black = C.botById(job.black);
      process.send({ id: job.id, game: playAndReview(white, black, opts) });
    });
    return;
  }
  if (opts.fit) { report(JSON.parse(fs.readFileSync(opts.fit, 'utf8')).games.flatMap(g => g.sides)); return; }

  const bots = C.BOTS.filter(b => !opts.bots || opts.bots.indexOf(b.id) >= 0);
  const pairings = [];
  bots.forEach((b, i) => { pairings.push([b, b]); if (bots[i + 1]) pairings.push([b, bots[i + 1]]); });
  const jobs = [];
  pairings.forEach(([x, y]) => { for (let g = 0; g < opts.games; g++) jobs.push(g % 2 ? { white: y.id, black: x.id } : { white: x.id, black: y.id }); });
  // Slowest (strongest) pairings first so the pool finishes together.
  jobs.sort((p, q) => (C.botById(q.white).rating + C.botById(q.black).rating) - (C.botById(p.white).rating + C.botById(p.black).rating));
  jobs.forEach((j, i) => { j.id = i; });

  const games = [], started = Date.now();
  let next = 0;
  const save = () => { if (opts.out) fs.writeFileSync(opts.out, JSON.stringify({ options: opts, games }, null, 1)); };
  await Promise.all(Array.from({ length: Math.min(opts.jobs, jobs.length) }, () => new Promise(resolve => {
    const child = fork(__filename, ['--worker', '--review-ms', String(opts.reviewMs), '--max-plies', String(opts.maxPlies)], { stdio: 'inherit' });
    const give = () => { if (next >= jobs.length) { child.kill(); resolve(); return; } child.send(jobs[next++]); };
    child.on('message', msg => {
      games.push(msg.game);
      const g = msg.game;
      console.log(`[${games.length}/${jobs.length}] ${g.white} vs ${g.black}: ${g.result} in ${g.plies} plies; accuracy ` +
        g.sides.map(s => s.accuracy === null ? '-' : s.accuracy.toFixed(1)).join(' / ') + `  (${((Date.now() - started) / 60000).toFixed(1)} min)`);
      save();
      give();
    });
    give();
  })));
  save();
  report(games.flatMap(g => g.sides));
}

main().catch(e => { console.error(e); process.exit(1); });
