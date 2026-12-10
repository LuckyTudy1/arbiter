/* Arbiter's self-training: self-play games, NNUE training and test matches.
 *
 * The same code runs in the browser Lab (in a worker, embedded through
 * toString()) and in Node (tools/train.js). It has no dependencies.
 *
 *   var L = LearningCore(engine, makeEngine);
 *
 * `engine` is a ChessCore API; `makeEngine()` returns a fresh, independent
 * one (test matches need two engines with different networks).
 *
 * A session plays Arbiter against itself with the current network, keeps the
 * quiet positions with their search scores and the game results, and trains
 * a copy of the network on them (the same network and loss as
 * tools/nnue/train.c). finishSession() then decides whether to keep the copy:
 * it must predict held-back games better, and win a test match at equal
 * thinking time; the match result gives its rating relative to the current
 * network.
 */
function LearningCore(E, makeEngine) {
  'use strict';
  if (!E || typeof E.think !== 'function') throw new Error('A ChessCore engine is required');
  var VERSION = 2, SCALE = 400;
  var START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  function seedNumber(seed) {
    if (typeof seed === 'number' && isFinite(seed)) return seed >>> 0;
    var str = String(seed == null ? 1 : seed), h = 2166136261;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function createRNG(seed) {
    var state = seedNumber(seed);
    return {
      next: function () {
        state = (state + 0x6D2B79F5) >>> 0;
        var t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      },
      state: function () { return state; }
    };
  }
  function sigmoid(x) { return 1 / (1 + Math.exp(-x)); }
  function pick(value, fallback) { return value === undefined || value === null ? fallback : value; }

  /* ---------------- self-play ---------------- */

  // A few random moves, then a check that neither side is already winning.
  function randomOpening(engine, rng, plies, limits) {
    for (var attempt = 0; attempt < 50; attempt++) {
      var pos = new engine.Position(START), ok = true;
      for (var i = 0; i < plies; i++) {
        var legal = pos.legalMoves();
        if (!legal.length) { ok = false; break; }
        pos.makeMove(legal[Math.floor(rng.next() * legal.length)]);
      }
      if (!ok || engine.gameStatus(pos).over) continue;
      engine.clearTT();
      if (Math.abs(engine.think(pos, limits).score) <= 300) return pos.fen();
    }
    return START;
  }

  // One game of Arbiter against itself. Returns the quiet positions with
  // their scores (centipawns, White's view) and the result (1, 0.5 or 0 for
  // White), so each position can be labelled.
  function selfPlayGame(engine, rng, opts) {
    opts = opts || {};
    var limits = { softNodes: pick(opts.softNodes, 3000), hardNodes: pick(opts.hardNodes, 12000), moveTime: 600000 };
    var maxPlies = pick(opts.maxPlies, 300);
    var fen = opts.startFen || randomOpening(engine, rng, pick(opts.randomPlies, 8), limits);
    var pos = new engine.Position(fen), positions = [], result = 0.5, reason = 'move limit', ply = 0;
    var winSide = 0, winStreak = 0, drawStreak = 0;
    engine.clearTT();
    for (;;) {
      var status = engine.gameStatus(pos);
      if (status.over) { result = status.result === '1-0' ? 1 : status.result === '0-1' ? 0 : 0.5; reason = status.reason; break; }
      if (ply >= maxPlies) break;
      var res = engine.think(pos, limits);
      if (!res.best) break;
      var white = pos.side === engine.WHITE ? res.score : -res.score;
      var quiet = !engine.mCap(res.best) && !engine.mPromo(res.best) && !engine.mEp(res.best);
      if (quiet && !pos.inCheck(pos.side) && Math.abs(res.score) < 3000) positions.push({ fen: pos.fen(), score: Math.round(white) });
      // Adjudicate clear wins and dead draws to save time.
      var side = white >= 1000 ? 1 : white <= -1000 ? -1 : 0;
      winStreak = side && side === winSide ? winStreak + 1 : side ? 1 : 0;
      winSide = side;
      if (winStreak >= 8) { result = side > 0 ? 1 : 0; reason = 'adjudicated win'; break; }
      drawStreak = ply >= 120 && Math.abs(white) <= 10 ? drawStreak + 1 : 0;
      if (drawStreak >= 20) { reason = 'adjudicated draw'; break; }
      pos.makeMove(res.best);
      ply++;
    }
    positions.forEach(function (p) { p.result = result; });
    return { positions: positions, result: result, plies: ply, reason: reason, start: fen };
  }

  /* ---------------- training ---------------- */

  // Feature indices for both sides of a position, as in arbiter-engine.js.
  function features(fen) {
    var pos = new E.Position(fen), us = [], them = [], white = pos.side === E.WHITE;
    for (var sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      var p = pos.board[sq];
      if (!p) continue;
      var black = (p & 8) ? 1 : 0, type = (p & 7) - 1, rank = sq >> 4, file = sq & 7;
      var w = (black ? 384 : 0) + type * 64 + rank * 8 + file;
      var b = (black ? 0 : 384) + type * 64 + (7 - rank) * 8 + file;
      if (white) { us.push(w); them.push(b); } else { us.push(b); them.push(w); }
    }
    return { us: us, them: them, white: white };
  }

  // Training target: lambda * sigmoid(score / 400) + (1 - lambda) * result,
  // both from the side to move's view.
  // A residual network adds to the classical evaluation, so each sample also
  // carries that evaluation (side to move's view, in network units).
  function prepare(samples, buckets, lambda, residual) {
    return samples.map(function (s) {
      var f = features(s.fen), score = f.white ? s.score : -s.score, result = f.white ? s.result : 1 - s.result;
      return { us: Int16Array.from(f.us), them: Int16Array.from(f.them), bucket: E.nnueBucket(f.us.length, buckets),
        base: residual ? E.evaluateClassical(new E.Position(s.fen)) / SCALE : 0,
        target: lambda * sigmoid(score / SCALE) + (1 - lambda) * result };
    });
  }

  function Trainer(model) {
    var net = E.decodeNnue(model);
    var H = net.hidden, NB = net.buckets;
    var W = net.inputWeights, Bh = net.hiddenBias, O = net.outputWeights, OB = net.outputBias;
    var params = [W, Bh, O, OB];
    var grads = params.map(function (p) { return new Float32Array(p.length); });
    var m = params.map(function (p) { return new Float32Array(p.length); });
    var v = params.map(function (p) { return new Float32Array(p.length); });
    var acc = new Float32Array(2 * H), dacc = new Float32Array(2 * H);
    var steps = 0, b1t = 1, b2t = 1;
    // The loss compares sigmoid(gain * output) with the target. For a residual
    // network, fitScale() sets gain so the classical evaluation alone fits the
    // targets as well as it can; otherwise the network would spend its effort
    // stretching the classical scores rather than correcting them.
    var gain = 1, scaled = false;
    var metadata = net.metadata || {};

    function forward(s) {
      var i, k, row;
      for (i = 0; i < H; i++) { acc[i] = Bh[i]; acc[H + i] = Bh[i]; }
      for (k = 0; k < s.us.length; k++) {
        row = s.us[k] * H;
        for (i = 0; i < H; i++) acc[i] += W[row + i];
        row = s.them[k] * H;
        for (i = 0; i < H; i++) acc[H + i] += W[row + i];
      }
      var base = s.bucket * 2 * H, out = OB[s.bucket] + s.base, x;
      for (i = 0; i < 2 * H; i++) { x = acc[i]; if (x > 0) { if (x > 1) x = 1; out += O[base + i] * x * x; } }
      return out;
    }
    function loss(prepared) {
      var total = 0;
      for (var n = 0; n < prepared.length; n++) { var e = sigmoid(gain * forward(prepared[n])) - prepared[n].target; total += e * e; }
      return prepared.length ? total / prepared.length : null;
    }
    function step(lr) {
      var b1 = 0.9, b2 = 0.999, eps = 1e-8;
      steps++; b1t *= b1; b2t *= b2;
      for (var p = 0; p < params.length; p++) {
        var P = params[p], G = grads[p], M = m[p], V = v[p];
        for (var i = 0; i < P.length; i++) {
          var g = G[i];
          if (g === 0 && M[i] === 0) continue;
          M[i] = b1 * M[i] + (1 - b1) * g;
          V[i] = b2 * V[i] + (1 - b2) * g * g;
          P[i] -= lr * (M[i] / (1 - b1t)) / (Math.sqrt(V[i] / (1 - b2t)) + eps);
          G[i] = 0;
        }
      }
    }
    // Train on prepared samples. onBatch(done, total) reports progress. The
    // first call fits the loss scale of a residual network to its samples.
    function train(prepared, opts, onBatch) {
      opts = opts || {};
      if (net.residual && !scaled && prepared.length) fitScale(prepared);
      var epochs = pick(opts.epochs, 1), lr = pick(opts.learningRate, 0.0002), batch = pick(opts.batchSize, 512);
      var rng = createRNG(pick(opts.seed, steps + 1)), order = [], i, n;
      for (i = 0; i < prepared.length; i++) order.push(i);
      var gW = grads[0], gB = grads[1], gO = grads[2], gOB = grads[3], seen = 0, total = 0, totalCount = 0;
      for (var epoch = 0; epoch < epochs; epoch++) {
        for (i = order.length - 1; i > 0; i--) { var j = Math.floor(rng.next() * (i + 1)), t = order[i]; order[i] = order[j]; order[j] = t; }
        for (var start = 0; start < order.length; start += batch) {
          var end = Math.min(order.length, start + batch), count = end - start;
          for (n = start; n < end; n++) {
            var s = prepared[order[n]], out = forward(s), pr = sigmoid(gain * out), err = pr - s.target;
            if (epoch === epochs - 1) { total += err * err; totalCount++; }
            var g = 2 * err * pr * (1 - pr) * gain / count, base = s.bucket * 2 * H, x;
            gOB[s.bucket] += g;
            for (i = 0; i < 2 * H; i++) {
              x = acc[i];
              if (x <= 0) dacc[i] = 0;
              else if (x >= 1) { gO[base + i] += g; dacc[i] = 0; }
              else { gO[base + i] += g * x * x; dacc[i] = g * O[base + i] * 2 * x; }
            }
            for (i = 0; i < H; i++) gB[i] += dacc[i] + dacc[H + i];
            for (var k = 0; k < s.us.length; k++) {
              var ru = s.us[k] * H, rt = s.them[k] * H;
              for (i = 0; i < H; i++) { gW[ru + i] += dacc[i]; gW[rt + i] += dacc[H + i]; }
            }
          }
          step(lr);
          seen += count;
          if (onBatch) onBatch(seen, epochs * order.length);
        }
      }
      return { loss: totalCount ? total / totalCount : null, samples: prepared.length, steps: steps };
    }
    // Fit gain to these samples by golden-section search. Returns the
    // equivalent sigmoid scale in centipawns (400 / gain).
    function fitScale(prepared) {
      var lo = 0.6, hi = 2, r = (Math.sqrt(5) - 1) / 2;
      function at(x) { gain = x; return loss(prepared); }
      var a = hi - r * (hi - lo), b = lo + r * (hi - lo), fa = at(a), fb = at(b);
      for (var i = 0; i < 30; i++) {
        if (fa < fb) { hi = b; b = a; fb = fa; a = hi - r * (hi - lo); fa = at(a); }
        else { lo = a; a = b; fa = fb; b = lo + r * (hi - lo); fb = at(b); }
      }
      gain = (lo + hi) / 2;
      scaled = true;
      return SCALE / gain;
    }
    return {
      hidden: H, buckets: NB, residual: net.residual,
      prepare: function (samples, lambda) { return prepare(samples, NB, pick(lambda, 0.75), net.residual); },
      train: train, loss: loss,
      fitScale: fitScale,
      scale: function () { return SCALE / gain; },
      setScale: function (k) { gain = SCALE / k; scaled = true; },
      scaled: function () { return scaled; },
      model: function (extra) {
        var meta = {};
        Object.keys(metadata).forEach(function (k) { meta[k] = metadata[k]; });
        Object.keys(extra || {}).forEach(function (k) { meta[k] = extra[k]; });
        return E.makeNnue({ hidden: H, buckets: NB, residual: net.residual, inputWeights: W, hiddenBias: Bh, outputWeights: O, outputBias: OB, metadata: meta });
      }
    };
  }

  // A new residual network whose output starts at zero, so it plays exactly
  // like the classical evaluation until it has learned something.
  function freshNetwork(opts) {
    opts = opts || {};
    var H = pick(opts.hidden, 64), NB = pick(opts.buckets, 8), rng = createRNG(pick(opts.seed, 1));
    var W = new Float32Array(768 * H);
    for (var i = 0; i < W.length; i++) W[i] = (rng.next() * 2 - 1) * 0.12;
    var B = new Float32Array(H);
    for (i = 0; i < H; i++) B[i] = 0.1;
    return E.makeNnue({ hidden: H, buckets: NB, residual: true, inputWeights: W, hiddenBias: B,
      outputWeights: new Float32Array(NB * 2 * H), outputBias: new Float32Array(NB), metadata: { name: 'Classical start' } });
  }

  /* ---------------- test matches ---------------- */

  // Rating difference from a score (0..1), and its 95% margin from the
  // spread of the paired results.
  function eloFromScore(score) {
    var s = Math.max(0.001, Math.min(0.999, score));
    return -400 * Math.log(1 / s - 1) / Math.LN10;
  }
  function scoreFromElo(elo) { return 1 / (1 + Math.pow(10, -elo / 400)); }
  // Log-likelihood ratio of "elo1" against "elo0" for paired results (the
  // normal approximation used by engine testers): above log((1-beta)/alpha)
  // the new side is stronger, below log(beta/(1-alpha)) it is not.
  function llr(pairScores, elo0, elo1) {
    var n = pairScores.length, mean = 0, variance = 0;
    if (n < 2) return 0;
    pairScores.forEach(function (x) { mean += x / n; });
    pairScores.forEach(function (x) { variance += (x - mean) * (x - mean) / n; });
    variance = Math.max(variance, 0.004);
    var s0 = scoreFromElo(elo0), s1 = scoreFromElo(elo1);
    return n * (s1 - s0) * (2 * mean - s0 - s1) / (2 * variance);
  }
  function summarize(pairScores, wins, draws, losses) {
    var n = pairScores.length, mean = 0, variance = 0;
    pairScores.forEach(function (x) { mean += x / n; });
    pairScores.forEach(function (x) { variance += (x - mean) * (x - mean) / Math.max(1, n - 1); });
    var margin = n > 1 ? 1.96 * Math.sqrt(variance / n) : 0.5;
    var s = Math.max(0.01, Math.min(0.99, mean));
    var eloMargin = margin * 400 / (Math.LN10 * s * (1 - s));
    return { games: wins + draws + losses, wins: wins, draws: draws, losses: losses, score: n ? mean : null,
      elo: n ? Math.round(eloFromScore(mean)) : null, margin: n ? Math.round(Math.min(eloMargin, 999)) : null };
  }

  // Nodes an engine searches per millisecond with its network, from a few
  // fixed positions.
  var SPEED_FENS = ['r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9',
    'r2q1rk1/1b2bppp/p2ppn2/1p6/3NP3/1BN1B3/PPP2PPP/R2Q1RK1 w - - 0 11', '2r2rk1/pp1q1ppp/2n1pn2/3p4/3P4/2PBPN2/P2Q1PPP/R4RK1 w - - 0 15'];
  function speedOf(engine, nodes) {
    var started = Date.now(), searched = 0;
    for (var i = 0; i < SPEED_FENS.length; i++) {
      engine.clearTT();
      searched += engine.think(new engine.Position(SPEED_FENS[i]), { softNodes: nodes, hardNodes: nodes, moveTime: 600000 }).nodes;
    }
    return searched / Math.max(1, Date.now() - started);
  }

  // Candidate against champion: each opening is played twice with colours
  // swapped. Each side searches a fixed number of nodes per move; with
  // equalTime (the default) the slower side's nodes are cut in proportion to
  // its speed, so both think for about the same time, as in real play.
  // With sprt: { elo0, elo1, alpha, beta, minPairs } the match stops as soon
  // as the results show the candidate is stronger by about elo1 or more
  // (verdict 'stronger') or not stronger than elo0 (verdict 'not stronger');
  // otherwise it ends after `pairs` pairs with verdict 'undecided'.
  function playMatch(candidate, champion, opts, onGame) {
    if (typeof makeEngine !== 'function') throw new Error('Matches need makeEngine');
    opts = opts || {};
    var pairs = pick(opts.pairs, 12), rng = createRNG(pick(opts.seed, 1));
    var softNodes = pick(opts.softNodes, 2000), hardNodes = pick(opts.hardNodes, 8000);
    var maxPlies = pick(opts.maxPlies, 300), test = opts.sprt || null;
    var cand = makeEngine(), champ = makeEngine();
    cand.loadNetwork(candidate); champ.loadNetwork(champion);
    var ratio = 1;   // candidate speed / champion speed
    if (opts.equalTime !== false) {
      var c1 = speedOf(cand, 6000), h1 = speedOf(champ, 6000), c2 = speedOf(cand, 6000), h2 = speedOf(champ, 6000);
      ratio = (c1 + c2) / Math.max(1e-9, h1 + h2);
      if (Math.abs(ratio - 1) < 0.05) ratio = 1;   // within the noise of measuring
    }
    function limitsFor(share) {
      return { softNodes: Math.max(50, Math.round(softNodes * share)), hardNodes: Math.max(200, Math.round(hardNodes * share)), moveTime: 600000 };
    }
    var candLimits = limitsFor(Math.min(1, ratio)), champLimits = limitsFor(Math.min(1, 1 / ratio));
    var bounds = test ? { lower: Math.log(pick(test.beta, 0.1) / (1 - pick(test.alpha, 0.05))), upper: Math.log((1 - pick(test.beta, 0.1)) / pick(test.alpha, 0.05)) } : null;
    var pairScores = [], wins = 0, draws = 0, losses = 0, verdict = test ? 'undecided' : null, ratioNow = 0;
    for (var p = 0; p < pairs; p++) {
      var fen = randomOpening(champ, rng, pick(opts.randomPlies, 8), champLimits), pairScore = 0;
      for (var c = 0; c < 2; c++) {
        var candidateWhite = c === 0, pos = new E.Position(fen), moves = [], ply = 0, result = 0.5, winSide = 0, winStreak = 0, drawStreak = 0;
        cand.clearTT(); champ.clearTT();
        for (;;) {
          var status = E.gameStatus(pos);
          if (status.over) { result = status.result === '1-0' ? 1 : status.result === '0-1' ? 0 : 0.5; break; }
          if (ply >= maxPlies) break;
          var candidateToMove = (pos.side === E.WHITE) === candidateWhite, engine = candidateToMove ? cand : champ;
          // Each engine replays the game so it sees repetitions. Moves are
          // plain numbers, the same in every engine instance.
          var mine = new engine.Position(fen);
          for (var k = 0; k < moves.length; k++) mine.makeMove(moves[k]);
          var res = engine.think(mine, candidateToMove ? candLimits : champLimits);
          if (!res.best) break;
          var white = pos.side === E.WHITE ? res.score : -res.score;
          var side = white >= 1000 ? 1 : white <= -1000 ? -1 : 0;
          winStreak = side && side === winSide ? winStreak + 1 : side ? 1 : 0;
          winSide = side;
          if (winStreak >= 8) { result = side > 0 ? 1 : 0; break; }
          drawStreak = ply >= 120 && Math.abs(white) <= 10 ? drawStreak + 1 : 0;
          if (drawStreak >= 20) break;
          pos.makeMove(res.best);
          moves.push(res.best);
          ply++;
        }
        var score = candidateWhite ? result : 1 - result;
        pairScore += score / 2;
        if (score === 1) wins++; else if (score === 0) losses++; else draws++;
        if (onGame) onGame({ wins: wins, draws: draws, losses: losses, games: p * 2 + c + 1, total: pairs * 2 });
      }
      pairScores.push(pairScore);
      if (test && pairScores.length >= pick(test.minPairs, 6)) {
        ratioNow = llr(pairScores, pick(test.elo0, 0), pick(test.elo1, 20));
        if (ratioNow >= bounds.upper) { verdict = 'stronger'; break; }
        if (ratioNow <= bounds.lower) { verdict = 'not stronger'; break; }
      }
    }
    var out = summarize(pairScores, wins, draws, losses);
    out.speedRatio = Math.round(ratio * 100) / 100;
    if (test) { out.verdict = verdict; out.llr = Math.round(ratioNow * 100) / 100; out.bounds = [Math.round(bounds.lower * 100) / 100, Math.round(bounds.upper * 100) / 100]; }
    return out;
  }

  /* ---------------- the end of a session ---------------- */

  // How a session decides whether to keep what it learned. job:
  //   trainer   the Trainer that learned during the session
  //   start     the network the session started from
  //   champion  the network Arbiter plays with now (null: classical)
  //   fresh     this session's positions used for training
  //   heldOut   positions from games kept out of training
  //   replay    positions saved from earlier sessions
  //   match     options for playMatch (pairs, nodes, seed, sprt)
  // Two more passes over the fresh and saved positions follow, and the
  // version that best predicts the held-out games is the candidate. If it
  // predicts them no better than the starting network, it is not kept and no
  // match is played. Otherwise it plays a test match at equal time, and is
  // kept only if the match shows it is stronger.
  function finishSession(job, onProgress) {
    var t = job.trainer, mix = t.prepare(job.fresh.concat(job.replay || [])), val = t.prepare(job.heldOut);
    if (t.residual && !t.scaled()) t.fitScale(mix);
    var reference = Trainer(job.start);
    reference.setScale(t.scale());
    var startLoss = reference.loss(val), best = t.model(), bestLoss = t.loss(val);
    for (var e = 0; e < 2; e++) {
      if (onProgress) onProgress({ phase: 'learning' });
      t.train(mix, { epochs: 1, learningRate: 0.0002, batchSize: 512, seed: pick(job.seed, 1) + e + 1 });
      var l = t.loss(val);
      if (l < bestLoss) { bestLoss = l; best = t.model(); }
    }
    var out = { candidate: best, startLoss: startLoss, loss: bestLoss, kept: false, reason: null, match: null };
    if (!val.length) { out.reason = 'no held-out games'; return out; }
    if (!(bestLoss < startLoss)) { out.reason = 'no better on held-out games'; return out; }
    if (onProgress) onProgress({ phase: 'testing', games: 0, total: 2 * pick(job.match && job.match.pairs, 12) });
    out.match = playMatch(best, job.champion, job.match, function (p) {
      if (onProgress) onProgress({ phase: 'testing', games: p.games, total: p.total, wins: p.wins, draws: p.draws, losses: p.losses });
    });
    out.kept = out.match.verdict === 'stronger';
    out.reason = out.kept ? 'stronger in games' : out.match.verdict === 'not stronger' ? 'not stronger in games' : 'not clearly stronger in games';
    return out;
  }

  return {
    version: VERSION, scale: SCALE, createRNG: createRNG, randomOpening: randomOpening,
    selfPlayGame: selfPlayGame, features: features, prepare: prepare, Trainer: Trainer, freshNetwork: freshNetwork,
    playMatch: playMatch, finishSession: finishSession, eloFromScore: eloFromScore, scoreFromElo: scoreFromElo, llr: llr, summarize: summarize
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = LearningCore;
if (typeof globalThis !== 'undefined') globalThis.LearningCore = LearningCore;
