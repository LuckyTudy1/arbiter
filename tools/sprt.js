#!/usr/bin/env node
'use strict';

// Engine-vs-engine regression testing with a sequential probability ratio test.
// Two UCI engines (normally two Arbiter builds) play paired openings with colours
// reversed. Each pair is one pentanomial observation; the test stops as soon as the
// evidence accepts H1 (new is at least elo1 stronger) or H0 (at most elo0).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { UciClient } = require('./match.js');
const Engine = require('../arbiter-engine.js');

const OPENING_LINES = [
  'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6', 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6', 'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6',
  'e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4', 'e4 e5 Nc3 Nf6 f4 d5 fxe5 Nxe4', 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6',
  'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6', 'e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6', 'e4 c5 Nc3 Nc6 g3 g6 Bg2 Bg7',
  'e4 c5 c3 d5 exd5 Qxd5 d4 Nf6', 'e4 e6 d4 d5 Nc3 Nf6 Bg5 Be7', 'e4 e6 d4 d5 Nd2 c5 exd5 exd5',
  'e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5', 'e4 c6 d4 d5 e5 Bf5 Nf3 e6', 'e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6',
  'e4 Nf6 e5 Nd5 d4 d6 Nf3 g6', 'e4 d6 d4 Nf6 Nc3 g6 Nf3 Bg7', 'e4 g6 d4 Bg7 Nc3 d6 f4 Nf6',
  'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7', 'd4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4', 'd4 d5 c4 dxc4 Nf3 Nf6 e3 e6',
  'd4 Nf6 c4 e6 Nc3 Bb4 e3 O-O', 'd4 Nf6 c4 e6 Nf3 b6 g3 Bb7', 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6',
  'd4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5', 'd4 f5 g3 Nf6 Bg2 g6 Nf3 Bg7', 'd4 d5 Nf3 Nf6 Bf4 e6 e3 Bd6',
  'c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5', 'c4 Nf6 Nc3 e6 Nf3 d5 d4 Be7', 'c4 c5 Nf3 Nf6 Nc3 Nc6 g3 g6',
  'Nf3 d5 g3 Nf6 Bg2 e6 O-O Be7', 'Nf3 Nf6 c4 e6 Nc3 d5 d4 Be7', 'g3 d5 Nf3 Nf6 Bg2 e6 O-O Be7'
];

function random(seed) {
  let state = seed >>> 0 || 0x9e3779b9;
  return function () {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function toUci(E, move) {
  return E.sqToAlg(E.mFrom(move)) + E.sqToAlg(E.mTo(move)) + (E.mPromo(move) ? ' pnbrqk'[E.mPromo(move)] : '');
}

// Book prefix of random length, two random legal plies, then a balance check so
// that pairs start from playable, varied positions.
function makeOpenings(count, seed, E) {
  const rng = random(seed), openings = [];
  let attempts = 0;
  while (openings.length < count && attempts++ < count * 50) {
    const line = OPENING_LINES[Math.floor(rng() * OPENING_LINES.length)].split(' ');
    const position = new E.Position(), moves = [];
    const length = 4 + Math.floor(rng() * (line.length - 3));
    for (let i = 0; i < length; i++) {
      const move = E.parseSAN(position, line[i]);
      moves.push(toUci(E, move)); position.makeMove(move);
    }
    for (let i = 0; i < 2; i++) {
      const legal = position.legalMoves();
      const move = legal[Math.floor(rng() * legal.length)];
      moves.push(toUci(E, move)); position.makeMove(move);
    }
    if (E.gameStatus(position).over) continue;
    E.clearTT();
    const check = E.think(position, { maxDepth: 6, moveTime: 2000 });
    if (Math.abs(check.score) > 120) continue;
    openings.push(moves);
  }
  if (openings.length < count) throw new Error('Could not generate enough balanced openings');
  return openings;
}

/* ---------- statistics ---------- */
function expectedScore(elo) { return 1 / (1 + Math.pow(10, -elo / 400)); }
function eloFromScore(score) { return score > 0 && score < 1 ? -400 * Math.log10(1 / score - 1) : null; }

// Pentanomial counts: index = pair points * 2, i.e. 0, 0.5, 1, 1.5, 2 points over two games.
function pentanomialStats(counts) {
  const pairs = counts.reduce((a, b) => a + b, 0);
  if (!pairs) return { pairs: 0, mean: null, variance: null };
  // Half a pseudo-pair in each outcome keeps the variance honest before every
  // outcome has appeared; its influence vanishes as real pairs accumulate.
  const prior = 0.5, total = pairs + 5 * prior;
  let mean = 0, variance = 0;
  counts.forEach((count, i) => { mean += (count + prior) / total * (i / 4); });
  counts.forEach((count, i) => { variance += (count + prior) / total * Math.pow(i / 4 - mean, 2); });
  return { pairs, mean, variance };
}

// Generalized SPRT, normal approximation over pair scores (logistic Elo bounds).
// The normal approximation needs a reasonable sample, so no verdict before minPairs.
function sprt(counts, elo0, elo1, alpha, beta, minPairs) {
  const stats = pentanomialStats(counts);
  const lower = Math.log(beta / (1 - alpha)), upper = Math.log((1 - beta) / alpha);
  if (!stats.pairs) return { llr: 0, lower, upper, decision: null, stats };
  const s0 = expectedScore(elo0), s1 = expectedScore(elo1);
  const llr = stats.pairs * (s1 - s0) * (2 * stats.mean - s0 - s1) / (2 * stats.variance);
  const decision = stats.pairs < (minPairs || 0) ? null : llr >= upper ? 'H1' : llr <= lower ? 'H0' : null;
  return { llr, lower, upper, decision, stats };
}

function eloEstimate(counts) {
  const stats = pentanomialStats(counts);
  if (!stats.pairs) return { elo: null, interval95: [null, null] };
  const error = Math.sqrt(stats.variance / stats.pairs) * 1.959964;
  const clamp = value => Math.min(1 - 1e-6, Math.max(1e-6, value));
  return {
    elo: eloFromScore(clamp(stats.mean)),
    interval95: [eloFromScore(clamp(stats.mean - error)), eloFromScore(clamp(stats.mean + error))]
  };
}

/* ---------- engines ---------- */
class ScoringClient extends UciClient {
  onLine(line) {
    if (line.startsWith('info ')) {
      const match = /\bscore (cp|mate) (-?\d+)/.exec(line);
      if (match) this.lastScore = match[1] === 'cp' ? Number(match[2]) : (Number(match[2]) > 0 ? 100000 : -100000);
    }
    super.onLine(line);
  }
}

function engineCommand(spec) {
  return /\.js$/i.test(spec) ? { executable: process.execPath, args: [spec] } : { executable: spec, args: [] };
}

async function openEngine(spec, options, timeout) {
  const command = engineCommand(spec);
  const client = new ScoringClient(command.executable, command.args, timeout);
  await client.start();
  if (options.length) {
    await client.request(options.map(([name, value]) => 'setoption name ' + name + ' value ' + value).concat('isready'),
      line => line === 'readyok' ? true : undefined, 'readyok');
  }
  return client;
}

/* ---------- games ---------- */
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

async function playGame(E, white, black, opening, options) {
  const position = new E.Position(), moves = [];
  for (const token of opening) {
    const move = position.legalMoves().find(item => toUci(E, item) === token);
    position.makeMove(move); moves.push(token);
  }
  await white.newGame(); await black.newGame();
  let winStreak = 0, drawStreak = 0, lastSign = 0;
  for (let ply = 0; ; ply++) {
    const status = E.gameStatus(position);
    if (status.over) return { result: status.result, reason: status.reason, plies: moves.length };
    if (ply >= options.maxPlies) return { result: '1/2-1/2', reason: 'adjudicated: ply cap', plies: moves.length };
    const mover = position.side === E.WHITE ? white : black;
    mover.lastScore = null;
    const token = await mover.bestMove(START_FEN, moves, options.moveTime);
    const move = position.legalMoves().find(item => toUci(E, item) === token);
    if (!move) throw new Error((mover.name || 'engine') + ' played illegal move ' + token + ' in ' + position.fen());
    // Scores are from the mover's view; convert to White's view for adjudication.
    const score = mover.lastScore === null ? null : (position.side === E.WHITE ? mover.lastScore : -mover.lastScore);
    position.makeMove(move); moves.push(token);
    if (score === null) { winStreak = 0; drawStreak = 0; continue; }
    const sign = Math.sign(score);
    winStreak = Math.abs(score) >= options.resignScore && sign === lastSign ? winStreak + 1 : (Math.abs(score) >= options.resignScore ? 1 : 0);
    lastSign = sign;
    drawStreak = Math.abs(score) <= options.drawScore && moves.length >= options.drawAfter ? drawStreak + 1 : 0;
    if (winStreak >= options.resignPlies) return { result: sign > 0 ? '1-0' : '0-1', reason: 'adjudicated: decisive score', plies: moves.length };
    if (drawStreak >= options.drawPlies) return { result: '1/2-1/2', reason: 'adjudicated: level score', plies: moves.length };
  }
}

function pointsFor(result, newIsWhite) {
  if (result === '1/2-1/2') return 0.5;
  return (result === '1-0') === newIsWhite ? 1 : 0;
}

/* ---------- runner ---------- */
function extractRef(ref) {
  const source = execFileSync('git', ['show', ref + ':arbiter-engine.js'], { cwd: path.resolve(__dirname, '..'), maxBuffer: 64 * 1024 * 1024 });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-base-'));
  const file = path.join(directory, 'arbiter-engine.js');
  fs.writeFileSync(file, source);
  return file;
}

async function runSprt(input) {
  const options = Object.assign({
    newEngine: path.resolve(__dirname, '../arbiter-engine.js'), baseEngine: null, baseRef: null,
    newOptions: [], baseOptions: [], moveTime: 50, maxPairs: 5000, concurrency: Math.max(1, Math.min(4, os.cpus().length - 1)),
    elo0: 0, elo1: 10, alpha: 0.05, beta: 0.05, minPairs: 50, seed: 1, maxPlies: 400,
    resignScore: 800, resignPlies: 8, drawScore: 10, drawPlies: 12, drawAfter: 80
  }, input);
  if (!options.baseEngine && !options.baseRef) throw new Error('Give --base <engine> or --base-ref <git ref>');
  if (options.baseRef) options.baseEngine = extractRef(options.baseRef);
  if (!(options.elo1 > options.elo0)) throw new Error('--elo1 must exceed --elo0');
  const timeout = Math.max(5000, options.moveTime * 4 + 2000);
  const E = Engine.createEngine();
  const counts = [0, 0, 0, 0, 0], wdl = { wins: 0, draws: 0, losses: 0 }, games = [];
  let nextPair = 0, decision = null, finished = 0;
  const started = Date.now();

  async function worker(slot) {
    const fresh = await openEngine(options.newEngine, options.newOptions, timeout);
    const base = await openEngine(options.baseEngine, options.baseOptions, timeout);
    try {
      while (!decision && nextPair < options.maxPairs) {
        const pair = nextPair++;
        const opening = makeOpenings(1, (options.seed * 2654435761 + pair) >>> 0, E)[0];
        let points = 0;
        for (let colour = 0; colour < 2; colour++) {
          const newIsWhite = colour === 0;
          const game = await playGame(E, newIsWhite ? fresh : base, newIsWhite ? base : fresh, opening, options);
          const score = pointsFor(game.result, newIsWhite);
          points += score;
          if (score === 1) wdl.wins++; else if (score === 0) wdl.losses++; else wdl.draws++;
          games.push(Object.assign({ pair, newColour: newIsWhite ? 'white' : 'black', opening, newScore: score }, game));
        }
        counts[Math.round(points * 2)]++;
        finished++;
        const test = sprt(counts, options.elo0, options.elo1, options.alpha, options.beta, options.minPairs);
        if (test.decision && !decision) decision = test.decision;
        if (options.onPair) options.onPair({ pair: finished, counts: counts.slice(), wdl: Object.assign({}, wdl), test, estimate: eloEstimate(counts), slot });
      }
    } finally {
      await Promise.all([fresh.close(), base.close()]);
    }
  }

  await Promise.all(Array.from({ length: options.concurrency }, (_, slot) => worker(slot)));
  const test = sprt(counts, options.elo0, options.elo1, options.alpha, options.beta, options.minPairs);
  return {
    format: 'arbiter-sprt-v1',
    config: { newEngine: options.newEngine, baseEngine: options.baseRef ? 'git:' + options.baseRef : options.baseEngine,
      newOptions: options.newOptions, baseOptions: options.baseOptions, moveTime: options.moveTime,
      elo0: options.elo0, elo1: options.elo1, alpha: options.alpha, beta: options.beta, minPairs: options.minPairs, seed: options.seed,
      maxPairs: options.maxPairs, concurrency: options.concurrency,
      adjudication: { maxPlies: options.maxPlies, resignScore: options.resignScore, resignPlies: options.resignPlies,
        drawScore: options.drawScore, drawPlies: options.drawPlies, drawAfter: options.drawAfter } },
    result: { decision: test.decision || 'inconclusive', llr: test.llr, bounds: [test.lower, test.upper],
      pairs: finished, pentanomial: counts, wdl, estimate: eloEstimate(counts), durationMs: Date.now() - started,
      meaning: 'H1: new build is at least elo1 stronger than base; H0: it is at most elo0 stronger. Elo is relative to base at this time control.' },
    games
  };
}

const HELP = `Usage: npm run sprt -- --base-ref <git ref> [options]
       npm run sprt -- --base <engine> [--new <engine>] [options]
  --new <path>            New engine: a .js file runs under Node (default ./arbiter-engine.js)
  --base <path>           Base engine path, or
  --base-ref <ref>        Extract arbiter-engine.js from this git commit/branch as the base
  --new-option N=V        UCI setoption for the new engine (repeatable), e.g. EvalFile=model.json
  --base-option N=V       UCI setoption for the base engine (repeatable)
  --movetime <ms>         Fixed time per move for both engines (default 50)
  --elo0 <n> --elo1 <n>   SPRT hypotheses in logistic Elo (default 0 and 10)
  --alpha <p> --beta <p>  Error rates (default 0.05 each)
  --min-pairs <n>         No verdict before this many pairs (default 50)
  --max-pairs <n>         Stop after this many opening pairs (default 5000)
  --concurrency <n>       Parallel pairs (default: CPUs - 1, at most 4)
  --seed <uint32>         Opening suite seed (default 1)
  --out <path>            Write the JSON report including every game
Games are adjudicated: decisive after 8 plies with both scores past 800 cp; drawn after
12 plies within 10 cp beyond ply 80; drawn at a 400-ply cap.
`;

function parseArgs(args) {
  const options = { newOptions: [], baseOptions: [] };
  const names = { '--new': 'newEngine', '--base': 'baseEngine', '--base-ref': 'baseRef', '--movetime': 'moveTime',
    '--elo0': 'elo0', '--elo1': 'elo1', '--alpha': 'alpha', '--beta': 'beta', '--max-pairs': 'maxPairs', '--min-pairs': 'minPairs',
    '--concurrency': 'concurrency', '--seed': 'seed', '--out': 'out' };
  const numeric = new Set(['moveTime', 'elo0', 'elo1', 'alpha', 'beta', 'maxPairs', 'minPairs', 'concurrency', 'seed']);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--help' || flag === '-h') { options.help = true; continue; }
    if (i + 1 >= args.length) throw new Error('Missing value for ' + flag);
    const value = args[++i];
    if (flag === '--new-option' || flag === '--base-option') {
      const at = value.indexOf('=');
      if (at < 1) throw new Error(flag + ' expects Name=Value');
      options[flag === '--new-option' ? 'newOptions' : 'baseOptions'].push([value.slice(0, at), value.slice(at + 1)]);
    } else if (names[flag]) {
      const name = names[flag];
      options[name] = numeric.has(name) ? Number(value) : (name === 'newEngine' || name === 'baseEngine' ? path.resolve(value) : value);
      if (numeric.has(name) && !Number.isFinite(options[name])) throw new Error('Invalid ' + flag);
    } else throw new Error('Unknown argument: ' + flag);
  }
  return options;
}

async function main(args) {
  const options = parseArgs(args);
  if (options.help) { process.stdout.write(HELP); return; }
  options.onPair = update => {
    const e = update.estimate;
    process.stdout.write('pairs ' + update.pair + '  W/D/L ' + update.wdl.wins + '/' + update.wdl.draws + '/' + update.wdl.losses +
      '  penta ' + update.counts.join(',') + '  LLR ' + update.test.llr.toFixed(2) + ' [' + update.test.lower.toFixed(2) + ', ' +
      update.test.upper.toFixed(2) + ']  Elo ' + (e.elo === null ? '?' : e.elo.toFixed(1)) +
      (e.interval95[0] === null ? '' : ' (' + e.interval95[0].toFixed(1) + ', ' + e.interval95[1].toFixed(1) + ')') + '\n');
  };
  const report = await runSprt(options);
  if (options.out) fs.writeFileSync(options.out, JSON.stringify(report, null, 2) + '\n');
  const r = report.result;
  process.stdout.write('Result: ' + (r.decision === 'H1' ? 'PASSED (H1 accepted)' : r.decision === 'H0' ? 'FAILED (H0 accepted)' : 'inconclusive') +
    ' after ' + r.pairs + ' pairs; Elo ' + (r.estimate.elo === null ? '?' : r.estimate.elo.toFixed(1)) + '\n');
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  process.stderr.write(error.message + '\n'); process.exitCode = 1;
});

module.exports = { runSprt, sprt, eloEstimate, pentanomialStats, expectedScore, makeOpenings, parseArgs };
