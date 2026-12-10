#!/usr/bin/env node
// Run an EPD test suite through a UCI engine at a fixed time per position.
//   node epdtest.js ENGINE_CMD SUITE.epd MOVETIME_MS [OUT.json]
// WAC-style positions: solved if the move is a "bm" move (or is not an "am"
// move). STS positions: points from the c8/c9 fields (best move 10).
'use strict';
const fs = require('fs');
const { spawn } = require('child_process');
const A = require('../../arbiter-engine.js');   // only for SAN conversion

const [cmd, suite, ms, out] = process.argv.slice(2);
const lines = fs.readFileSync(suite, 'utf8').split('\n').filter(l => l.trim());

function parse(line) {
  const parts = line.trim().split(/\s+/);
  const fen = parts.slice(0, 4).join(' ') + ' 0 1';
  const ops = {};
  for (const m of line.slice(parts.slice(0, 4).join(' ').length).matchAll(/(\w+)\s+("[^"]*"|[^;]*);/g)) ops[m[1]] = m[2].replace(/^"|"$/g, '').trim();
  return { fen, ops };
}
const strip = s => s.replace(/[+#!?]/g, '');

const engine = spawn(cmd, [], { stdio: ['pipe', 'pipe', 'inherit'] });
let buffer = '', waiting = null;
engine.stdout.on('data', d => {
  buffer += d;
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
    if (waiting && waiting.re.test(line)) { const w = waiting; waiting = null; w.resolve(line); }
  }
});
const send = s => engine.stdin.write(s + '\n');
const wait = re => new Promise(resolve => { waiting = { re, resolve }; });

(async () => {
  send('uci'); await wait(/^uciok/);
  const results = [];
  let solved = 0, points = 0, maxPoints = 0;
  for (const line of lines) {
    const { fen, ops } = parse(line);
    send('ucinewgame'); send('isready'); await wait(/^readyok/);
    send('position fen ' + fen); send('go movetime ' + ms);
    const best = (await wait(/^bestmove/)).split(/\s+/)[1];
    const pos = new A.Position(fen);
    const move = pos.legalMoves().find(m => A.sqToAlg(A.mFrom(m)) + A.sqToAlg(A.mTo(m)) + (A.mPromo(m) ? ' pnbrqk'[A.mPromo(m)] : '') === best);
    const san = move ? strip(A.toSAN(pos, move)) : '?';
    let ok, pts = null;
    if (ops.c9 && ops.c8) {         // STS: moves (UCI) and points
      const ucis = ops.c9.split(/\s+/), vals = ops.c8.split(/\s+/).map(Number);
      const k = ucis.indexOf(best);
      pts = k >= 0 ? vals[k] : 0;
      points += pts; maxPoints += Math.max(...vals);
      ok = pts === Math.max(...vals);
    } else {
      const bm = ops.bm ? ops.bm.split(/\s+/).map(strip) : null, am = ops.am ? ops.am.split(/\s+/).map(strip) : null;
      ok = bm ? bm.includes(san) : !am.includes(san);
    }
    if (ok) solved++;
    results.push({ id: ops.id, fen, played: san, uci: best, bm: ops.bm || null, am: ops.am || null, ok, points: pts });
  }
  send('quit');
  const summary = { suite, movetimeMs: +ms, positions: lines.length, solved, percent: 100 * solved / lines.length };
  if (maxPoints) Object.assign(summary, { points, maxPoints, pointsPercent: 100 * points / maxPoints });
  console.log(JSON.stringify(summary));
  if (out) fs.writeFileSync(out, JSON.stringify({ summary, results }, null, 1));
})();
