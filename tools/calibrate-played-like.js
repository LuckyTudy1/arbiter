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

  // Review: the same search and classification as the app's completeReview.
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
    const v = C.classifyMove({ bestScore: before.score, playedScore: -after.score, isBest: before.best === uci, book: book });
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
// Least squares for rating = a + b*x + c*x^2 over the per-side samples.
function fitQuadratic(points) {
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], R = [0, 0, 0];
  points.forEach(([x, y, w]) => {
    const v = [1, x, x * x];
    for (let i = 0; i < 3; i++) { R[i] += w * v[i] * y; for (let j = 0; j < 3; j++) S[i][j] += w * v[i] * v[j]; }
  });
  // Gaussian elimination
  for (let i = 0; i < 3; i++) {
    let p = i; for (let r = i + 1; r < 3; r++) if (Math.abs(S[r][i]) > Math.abs(S[p][i])) p = r;
    [S[i], S[p]] = [S[p], S[i]]; [R[i], R[p]] = [R[p], R[i]];
    for (let r = i + 1; r < 3; r++) { const f = S[r][i] / S[i][i]; for (let c = i; c < 3; c++) S[r][c] -= f * S[i][c]; R[r] -= f * R[i]; }
  }
  const x = [0, 0, 0];
  for (let i = 2; i >= 0; i--) { let s = R[i]; for (let c = i + 1; c < 3; c++) s -= S[i][c] * x[c]; x[i] = s / S[i][i]; }
  return x;
}
function report(samples) {
  const usable = samples.filter(s => s.accuracy !== null && s.moves >= 8);
  const byBot = {};
  usable.forEach(s => { (byBot[s.bot] = byBot[s.bot] || []).push(s); });
  console.log('bot        rating  n   accuracy (mean ± sd)   acpl   played-like (current model)');
  C.BOTS.forEach(b => {
    const list = byBot[b.id]; if (!list) return;
    const acc = list.map(s => s.accuracy), mean = acc.reduce((t, a) => t + a, 0) / acc.length;
    const sd = Math.sqrt(acc.reduce((t, a) => t + (a - mean) * (a - mean), 0) / Math.max(1, acc.length - 1));
    const acpl = list.reduce((t, s) => t + s.acpl, 0) / list.length;
    const est = list.map(s => C.playedLike ? C.playedLike({ accuracy: s.accuracy, moves: s.moves }) : NaN);
    const estMean = est.reduce((t, a) => t + a, 0) / est.length;
    console.log(b.id.padEnd(10), String(b.rating).padStart(6), String(list.length).padStart(3),
      ('  ' + mean.toFixed(1) + ' ± ' + sd.toFixed(1)).padEnd(22), acpl.toFixed(0).padStart(5), '  ', isNaN(estMean) ? '-' : estMean.toFixed(0));
  });
  // Fit on per-bot mean accuracy so every bot weighs the same.
  const points = Object.keys(byBot).map(id => {
    const list = byBot[id], mean = list.reduce((t, s) => t + s.accuracy, 0) / list.length;
    return [mean, list[0].rating, 1];
  });
  if (points.length >= 3) {
    const [a, b, c] = fitQuadratic(points);
    console.log('\nfit on bot means: rating = ' + a.toFixed(2) + ' + ' + b.toFixed(4) + '*acc + ' + c.toFixed(6) + '*acc^2');
  }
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
