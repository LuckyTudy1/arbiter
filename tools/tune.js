#!/usr/bin/env node
/* Fit the classical evaluation's weights to positions from tools/datagen.js
   (Texel tuning).

     node tools/tune.js data/gen1/*.txt --valfile data/val.txt
     node tools/tune.js data/gen1/*.txt --valfile data/val.txt --write

   Every weight of the classical evaluation lives in the EVAL_PARAMS block of
   arbiter-engine.js. The evaluation is linear in those weights once the
   game phase and the drawish scaling of each position are known, so each
   position is reduced to a sparse list of weight coefficients, and the
   weights are fitted by gradient descent (Adam, full batch) to minimise

     (sigmoid(eval / K) - target)^2,
     target = lambda * sigmoid(score / 400) + (1 - lambda) * result

   with the target the network trainer uses. K is first fitted to the current
   weights and then held, so the fit changes how the terms compare with each
   other and not the size of the scores, which the search's margins are set
   for. A small L2 penalty pulls each weight towards its current value, so
   rarely seen weights do not chase a few positions. The iteration with the
   lowest validation loss (the --valfile positions, or else the last 2% of
   each file) is kept.

   Options: --valfile FILE, --iterations N (default 400), --lr X (default 2),
   --lambda X (default 0.75), --reg X (default 1e-9), --scale K (default:
   fitted), --limit N positions per
   file, --out FILE (write the fitted weights as JSON), --write (rewrite
   arbiter-engine.js with the fitted weights, rounded to whole centipawns).

   Before fitting, the tool checks that its reading of each position matches
   the engine's own evaluation. A fitted evaluation is only better if it wins
   games: test it with tools/sprt.js. */
'use strict';
const fs = require('fs');
const path = require('path');

const ENGINE = path.join(__dirname, '..', 'arbiter-engine.js');
const BEGIN = '  // EVAL-PARAMS-BEGIN\n  var EVAL_PARAMS = ';
const END = ';\n  // EVAL-PARAMS-END';

function readParams(source) {
  const a = source.indexOf(BEGIN), b = source.indexOf(END);
  if (a < 0 || b < a) throw new Error('EVAL_PARAMS block not found');
  return JSON.parse(source.slice(a + BEGIN.length, b));
}

function formatRows(values, perRow, indent) {
  const rows = [];
  for (let i = 0; i < values.length; i += perRow) rows.push(values.slice(i, i + perRow).join(', '));
  return '[' + rows.join(',\n' + indent + ' ') + ']';
}

// The block as it appears in the engine: piece-square tables 8 to a row,
// rank 8 first, and every other group on one line.
function formatParams(ep) {
  const lines = Object.keys(ep).map(key => {
    const v = ep[key];
    if (key === 'pstMg' || key === 'pstEg')
      return '    "' + key + '": [\n      [],\n' + v.slice(1).map(t => '      ' + formatRows(t, 8, '      ')).join(',\n') + '\n    ]';
    if (v.length > 40) return '    "' + key + '": ' + formatRows(v, 20, '     ');
    return '    "' + key + '": [' + v.join(', ') + ']';
  });
  return '{\n' + lines.join(',\n') + '\n  }';
}

function replaceParams(source, ep) {
  const a = source.indexOf(BEGIN), b = source.indexOf(END);
  if (a < 0 || b < a) throw new Error('EVAL_PARAMS block not found');
  return source.slice(0, a + BEGIN.length) + formatParams(ep) + source.slice(b);
}

/* ---------- the evaluation as a linear function of the weights ---------- */

// Weights of each group belong to the middlegame (0), the endgame (1), or
// neither (2: added after the phase blend and the drawish scaling).
const PAIRS = ['doubled', 'isolated', 'pawnProtected', 'outpostKnight', 'outpostBishop', 'rookOpen', 'rookSemiOpen', 'rookSeventh', 'bishopPair',
  'pawnPhalanx', 'passedBlocked', 'minorBehindPawn', 'bishopPawns'];
function groupClass(key, i) {
  if (key === 'tempo') return 2;
  if (PAIRS.includes(key)) return i;
  if (key === 'passedKing') return 1;
  if (key === 'kingShield' || key === 'kingDanger') return 0;
  if (/Mg$/.test(key)) return 0;
  if (/Eg$/.test(key)) return 1;
  throw new Error('unknown weight group ' + key);
}

function layout(ep) {
  const off = {}, cls = [];
  let n = 0;
  for (const key of Object.keys(ep)) {
    if (key === 'pstMg' || key === 'pstEg') {
      off[key] = [];
      for (let t = 0; t < ep[key].length; t++) {
        off[key][t] = n;
        for (let i = 0; i < ep[key][t].length; i++) { cls.push(groupClass(key, i)); n++; }
      }
    } else {
      off[key] = n;
      for (let i = 0; i < ep[key].length; i++) { cls.push(groupClass(key, i)); n++; }
    }
  }
  return { off, cls: Int8Array.from(cls), n };
}

function flatten(ep, L) {
  const theta = new Float64Array(L.n);
  for (const key of Object.keys(ep)) {
    if (key === 'pstMg' || key === 'pstEg') ep[key].forEach((t, i) => theta.set(t, L.off[key][i]));
    else theta.set(ep[key], L.off[key]);
  }
  return theta;
}

function unflatten(theta, ep, L) {
  const out = {};
  const take = (at, len) => Array.from(theta.subarray(at, at + len), x => Math.round(x) + 0);
  for (const key of Object.keys(ep)) {
    if (key === 'pstMg' || key === 'pstEg') out[key] = ep[key].map((t, i) => take(L.off[key][i], t.length));
    else out[key] = take(L.off[key], ep[key].length);
  }
  return out;
}

// Reads positions the way evaluateClassical does and returns, from White's
// side, the coefficient of each weight. Must stay in step with the engine:
// main() checks it against evaluateClassical before fitting.
function Tracer(A, ep) {
  const L = layout(ep), O = L.off;
  const P = A.P, N = A.N, B = A.B, R = A.R, Q = A.Q, K = A.K, BLACK = A.BLACK, WHITE = A.WHITE;
  const VAL = [0, 100, 320, 330, 500, 900, 20000], PHASE_W = [0, 0, 1, 1, 2, 4, 0];
  const KNIGHT_OFF = [-33, -31, -18, -14, 14, 18, 31, 33], BISHOP_OFF = [-17, -15, 15, 17];
  const ROOK_OFF = [-16, -1, 1, 16], KING_OFF = [-17, -16, -15, -1, 1, 15, 16, 17];
  const ATT_WEIGHT = [0, 0, 2, 2, 3, 5, 0];
  const onBoard = sq => (sq & 0x88) === 0, fileOf = sq => sq & 15, rankOf = sq => sq >> 4;
  const sqDist = (a, b) => Math.max(Math.abs(fileOf(a) - fileOf(b)), Math.abs(rankOf(a) - rankOf(b)));
  const centerDist = sq => {
    const f = fileOf(sq), r = rankOf(sq);
    return Math.max(f < 4 ? 3 - f : f - 4, r < 4 ? 3 - r : r - 4);
  };
  const count = new Float64Array(L.n), touched = [];
  const add = (i, c) => { if (count[i] === 0) touched.push(i); count[i] += c; };

  // Returns { idx, coef, fixed } with eval = fixed + sum coef * theta[idx].
  function trace(pos, theta) {
    const bd = pos.board;
    const wFiles = new Int8Array(8), bFiles = new Int8Array(8), wRankMax = new Int8Array(8).fill(-1), bRankMin = new Int8Array(8).fill(8);
    const wPawnAtt = new Int8Array(128), bPawnAtt = new Int8Array(128);
    // 1 pawn, 2 knight, 4 rook, 8 queen, 16 king, 32 bishop
    const wAttacks = new Int8Array(128), bAttacks = new Int8Array(128), pieces = [], passers = [];
    let wBishops = 0, bBishops = 0, wNonPawn = 0, bNonPawn = 0, phase = 0, wLight = 0, bLight = 0;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      const pc = bd[sq];
      if (!pc) continue;
      const type = pc & 7, r = rankOf(sq), f = fileOf(sq);
      if (type === P) {
        if (pc & BLACK) {
          bFiles[f]++; bLight += (r + f) & 1; if (r < bRankMin[f]) bRankMin[f] = r;
          if (onBoard(sq - 15)) { bPawnAtt[sq - 15] = 1; bAttacks[sq - 15] = 1; }
          if (onBoard(sq - 17)) { bPawnAtt[sq - 17] = 1; bAttacks[sq - 17] = 1; }
        } else {
          wFiles[f]++; wLight += (r + f) & 1; if (r > wRankMax[f]) wRankMax[f] = r;
          if (onBoard(sq + 15)) { wPawnAtt[sq + 15] = 1; wAttacks[sq + 15] = 1; }
          if (onBoard(sq + 17)) { wPawnAtt[sq + 17] = 1; wAttacks[sq + 17] = 1; }
        }
      } else if (type !== K) {
        if (type === B) { if (pc & BLACK) bBishops++; else wBishops++; }
        if (pc & BLACK) bNonPawn += VAL[type]; else wNonPawn += VAL[type];
      }
      phase += PHASE_W[type];
    }
    const wKing = pos.kings[0], bKing = pos.kings[1];
    let wAttack = 0, bAttack = 0, wPawns = 0, bPawns = 0;
    for (let i = 0; i < 8; i++) { wPawns += wFiles[i]; bPawns += bFiles[i]; }
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      const pc = bd[sq];
      if (!pc) continue;
      const type = pc & 7, r = rankOf(sq), f = fileOf(sq), black = (pc & BLACK) !== 0, s = black ? -1 : 1;
      const idx = black ? (7 - r) * 8 + f : r * 8 + f;
      const vis = (7 - (idx >> 3)) * 8 + (idx & 7);   // the tables are written rank 8 first
      const oppKing = black ? wKing : bKing, oppPawnAtt = black ? wPawnAtt : bPawnAtt, ownPawnAtt = black ? bPawnAtt : wPawnAtt;
      const ownAtt = black ? bAttacks : wAttacks;
      let att = 0;
      if (type !== K) pieces.push(sq);
      add(O.materialMg + type, s); add(O.materialEg + type, s);
      add(O.pstMg[type] + vis, s); add(O.pstEg[type] + vis, s);
      if (type !== P && type !== K && oppPawnAtt[sq]) { add(O.threatByPawnMg + type, s); add(O.threatByPawnEg + type, s); }
      if (type === P) {
        const own = black ? bFiles : wFiles;
        if (own[f] > 1) { add(O.doubled, s); add(O.doubled + 1, s); }
        if ((f === 0 || !own[f - 1]) && (f === 7 || !own[f + 1])) { add(O.isolated, s); add(O.isolated + 1, s); }
        let passed = true;
        for (let nf = f - 1; nf <= f + 1; nf++) {
          if (nf < 0 || nf > 7) continue;
          if (black) { if (wFiles[nf] && wRankMax[nf] < r) passed = false; }
          else if (bFiles[nf] && bRankMin[nf] > r) passed = false;
        }
        if (passed) {
          const adv = black ? 7 - r : r;
          add(O.passedMg + adv, s); add(O.passedEg + adv, s);
          if (bd[sq + (black ? -16 : 16)]) { add(O.passedBlocked, s); add(O.passedBlocked + 1, s); }
          else passers.push(sq);
          add(O.passedKing, s * (sqDist(oppKing, sq) - sqDist(black ? bKing : wKing, sq)) * adv);
        }
        if (ownPawnAtt[sq]) { add(O.pawnProtected, s); add(O.pawnProtected + 1, s); }
        if ((f > 0 && bd[sq - 1] === pc) || (f < 7 && bd[sq + 1] === pc)) { add(O.pawnPhalanx, s); add(O.pawnPhalanx + 1, s); }
      } else if (type === N || type === B) {
        let mob = 0;
        if (type === N) {
          for (const d of KNIGHT_OFF) {
            const t = sq + d;
            if (!onBoard(t)) continue;
            ownAtt[t] |= 2;
            const tp = bd[t];
            if (tp && ((tp & BLACK) !== 0) === black) continue;
            if (oppPawnAtt[t]) continue;
            mob++;
            if (sqDist(t, oppKing) <= 1) att += ATT_WEIGHT[N];
          }
          mob = Math.min(mob, 8);
          add(O.mobilityKnightMg + mob, s); add(O.mobilityKnightEg + mob, s);
        } else {
          for (const d of BISHOP_OFF) {
            for (let t = sq + d; onBoard(t); t += d) {
              ownAtt[t] |= 32;
              const tp = bd[t];
              if (tp && ((tp & BLACK) !== 0) === black) break;
              if (!oppPawnAtt[t]) mob++;
              if (sqDist(t, oppKing) <= 1) att += ATT_WEIGHT[B];
              if (tp) break;
            }
          }
          mob = Math.min(mob, 13);
          add(O.mobilityBishopMg + mob, s); add(O.mobilityBishopEg + mob, s);
          const same = (r + f) & 1 ? (black ? bLight : wLight) : (black ? bPawns - bLight : wPawns - wLight);
          add(O.bishopPawns, s * same); add(O.bishopPawns + 1, s * same);
        }
        if ((black ? r > 0 : r < 7) && bd[sq + (black ? -16 : 16)] === (P | (black ? BLACK : 0))) { add(O.minorBehindPawn, s); add(O.minorBehindPawn + 1, s); }
        if (ownPawnAtt[sq] && !oppPawnAtt[sq]) {
          const advRank = black ? 7 - r : r;
          if (advRank >= 3 && advRank <= 5) {
            let canBeHit = false;
            for (const nf of [f - 1, f + 1]) {
              if (nf < 0 || nf > 7) continue;
              if (black) { if (wFiles[nf] && wRankMax[nf] < r) canBeHit = true; }
              else if (bFiles[nf] && bRankMin[nf] > r) canBeHit = true;
            }
            if (!canBeHit) {
              const o = type === N ? O.outpostKnight : O.outpostBishop;
              add(o, s); add(o + 1, s);
            }
          }
        }
      } else if (type === R) {
        let mob = 0;
        for (const d of ROOK_OFF) {
          for (let t = sq + d; onBoard(t); t += d) {
            ownAtt[t] |= 4;
            const tp = bd[t];
            if (tp && ((tp & BLACK) !== 0) === black) break;
            if (!oppPawnAtt[t]) mob++;
            if (sqDist(t, oppKing) <= 1) att += ATT_WEIGHT[R];
            if (tp) break;
          }
        }
        mob = Math.min(mob, 14);
        add(O.mobilityRookMg + mob, s); add(O.mobilityRookEg + mob, s);
        const ownP = black ? bFiles : wFiles, oppP = black ? wFiles : bFiles;
        if (!ownP[f]) { const o = oppP[f] ? O.rookSemiOpen : O.rookOpen; add(o, s); add(o + 1, s); }
        if ((black ? 7 - r : r) === 6) { add(O.rookSeventh, s); add(O.rookSeventh + 1, s); }
      } else if (type === Q) {
        let mob = 0;
        for (const d of KING_OFF) {
          for (let t = sq + d; onBoard(t); t += d) {
            ownAtt[t] |= 8;
            const tp = bd[t];
            if (tp && ((tp & BLACK) !== 0) === black) break;
            if (!oppPawnAtt[t]) mob++;
            if (sqDist(t, oppKing) <= 1) att += ATT_WEIGHT[Q];
            if (tp) break;
          }
        }
        mob = Math.min(mob, 27);
        add(O.mobilityQueenMg + mob, s); add(O.mobilityQueenEg + mob, s);
      } else if (type === K) {
        for (const d of KING_OFF) if (onBoard(sq + d)) ownAtt[sq + d] |= 16;
        const fwd = black ? -16 : 16, ownPawn = P | (black ? BLACK : 0);
        const scale = Math.min(1, (black ? wNonPawn : bNonPawn) / 1400), ownPF = black ? bFiles : wFiles;
        let near = 0, far = 0, open = 0;
        for (let sf = -1; sf <= 1; sf++) {
          if (onBoard(sq + fwd + sf) && bd[sq + fwd + sf] === ownPawn) near++;
          if (onBoard(sq + 2 * fwd + sf) && bd[sq + 2 * fwd + sf] === ownPawn) far++;
        }
        for (let kf = f - 1; kf <= f + 1; kf++) if (kf >= 0 && kf <= 7 && !ownPF[kf]) open++;
        add(O.kingShield, s * near * scale); add(O.kingShield + 1, s * far * scale); add(O.kingShield + 2, s * open * scale);
      }
      if (black) bAttack += att; else wAttack += att;
    }
    for (const sq of pieces) {
      const pc = bd[sq], type = pc & 7, black = (pc & BLACK) !== 0, s = black ? -1 : 1;
      const enemy = black ? wAttacks[sq] : bAttacks[sq];
      if (!enemy) continue;
      if (!(black ? bAttacks[sq] : wAttacks[sq])) { add(O.hangingMg + type, s); add(O.hangingEg + type, s); }
      if (enemy & 34) { add(O.threatByMinorMg + type, s); add(O.threatByMinorEg + type, s); }
      if (enemy & 4) { add(O.threatByRookMg + type, s); add(O.threatByRookEg + type, s); }
    }
    for (const sq of passers) {
      const black = (bd[sq] & BLACK) !== 0;
      if (black ? wAttacks[sq - 16] : bAttacks[sq + 16]) continue;
      const adv = black ? 7 - rankOf(sq) : rankOf(sq);
      add(O.passedFreeMg + adv, black ? -1 : 1); add(O.passedFreeEg + adv, black ? -1 : 1);
    }
    // Safe checks: squares an enemy piece attacks, from which it would check
    // the king, that hold no enemy piece and that the king's side does not
    // attack. s is the sign for the checking side.
    const safeChecks = (ksq, enemyColor, enemyAtt, ownAtt, s) => {
      for (const d of KNIGHT_OFF) {
        const t = ksq + d;
        if (!onBoard(t) || !(enemyAtt[t] & 2) || ownAtt[t]) continue;
        if (bd[t] && (bd[t] & BLACK) === enemyColor) continue;
        add(O.safeCheckMg + N, s); add(O.safeCheckEg + N, s);
      }
      for (const d of KING_OFF) {
        const diagonal = d === -17 || d === -15 || d === 15 || d === 17, bit = diagonal ? 32 : 4, type = diagonal ? B : R;
        for (let t = ksq + d; onBoard(t); t += d) {
          const p = bd[t];
          if (p && (p & BLACK) === enemyColor) break;
          if (!ownAtt[t]) {
            if (enemyAtt[t] & bit) { add(O.safeCheckMg + type, s); add(O.safeCheckEg + type, s); }
            if (enemyAtt[t] & 8) { add(O.safeCheckMg + Q, s); add(O.safeCheckEg + Q, s); }
          }
          if (p) break;
        }
      }
    };
    safeChecks(wKing, BLACK, bAttacks, wAttacks, -1);
    safeChecks(bKing, WHITE, wAttacks, bAttacks, 1);
    if (wBishops >= 2) { add(O.bishopPair, 1); add(O.bishopPair + 1, 1); }
    if (bBishops >= 2) { add(O.bishopPair, -1); add(O.bishopPair + 1, -1); }
    if (bNonPawn >= 900) add(O.kingDanger + Math.min(79, bAttack), -1);
    if (wNonPawn >= 900) add(O.kingDanger + Math.min(79, wAttack), 1);
    add(O.tempo, pos.side === WHITE ? 1 : -1);

    const phi = Math.min(phase, 24) / 24;
    const drawish = wPawns === 0 && bPawns === 0 && Math.abs(wNonPawn - bNonPawn) < 400 ? 0.25 : 1;
    const idx = [], coef = [];
    let blended = 0, tempo = 0;
    for (const i of touched) {
      const c = count[i];
      count[i] = 0;
      if (c === 0) continue;
      const w = L.cls[i] === 0 ? phi : L.cls[i] === 1 ? 1 - phi : 1;
      idx.push(i);
      coef.push(L.cls[i] === 2 ? c : c * w * drawish);
      if (L.cls[i] === 2) tempo += c * theta[i];
      else blended += c * w * theta[i];
    }
    touched.length = 0;
    // The bare-king mating term depends on the score's sign and size, so it
    // is taken as fixed at the current weights.
    let fixed = 0;
    if (blended > 400 && bPawns === 0 && bNonPawn <= 330) fixed = 12 * (3 - centerDist(bKing)) + 8 * (7 - sqDist(wKing, bKing));
    else if (blended < -400 && wPawns === 0 && wNonPawn <= 330) fixed = -(12 * (3 - centerDist(wKing)) + 8 * (7 - sqDist(wKing, bKing)));
    return { idx, coef, fixed: fixed * drawish, value: (blended + fixed) * drawish + tempo };
  }
  return { trace, layout: L };
}

/* ---------- fitting ---------- */

function parse(argv) {
  const opts = { files: [], valfile: null, iterations: 400, lr: 2, lambda: 0.75, reg: 1e-9, scale: 0, limit: Infinity, out: null, write: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n\/\* ?/, '')); process.exit(0); }
    if (a === '--write') opts.write = true;
    else if (a === '--valfile' || a === '--out') opts[a.slice(2)] = argv[++i];
    else if (['--iterations', '--lr', '--lambda', '--reg', '--scale', '--limit'].includes(a)) {
      opts[a.slice(2)] = Number(argv[++i]);
      if (!Number.isFinite(opts[a.slice(2)]) || opts[a.slice(2)] < 0) throw new Error('Invalid ' + a);
    } else if (a.startsWith('--')) throw new Error('Unknown option ' + a);
    else opts.files.push(a);
  }
  if (!opts.files.length) throw new Error('No data files given (see --help)');
  return opts;
}

const sigmoid = x => 1 / (1 + Math.exp(-x));

// Packs traced positions into flat arrays for fast passes.
function Dataset() {
  let idx = new Int32Array(1 << 20), coef = new Float32Array(1 << 20), used = 0;
  const start = [0], fixed = [], target = [];
  return {
    push(t, y) {
      if (used + t.idx.length > idx.length) {
        const ni = new Int32Array(idx.length * 2); ni.set(idx); idx = ni;
        const nc = new Float32Array(coef.length * 2); nc.set(coef); coef = nc;
      }
      idx.set(t.idx, used); coef.set(t.coef, used); used += t.idx.length;
      start.push(used); fixed.push(t.fixed); target.push(y);
    },
    finish() { return { idx, coef, start: Int32Array.from(start), fixed: Float64Array.from(fixed), target: Float64Array.from(target), n: target.length }; }
  };
}

// Mean loss, and its gradient added into grad when given.
function pass(d, theta, scale, grad) {
  let loss = 0;
  for (let p = 0; p < d.n; p++) {
    let v = d.fixed[p];
    const a = d.start[p], b = d.start[p + 1];
    for (let k = a; k < b; k++) v += d.coef[k] * theta[d.idx[k]];
    const s = sigmoid(v / scale), e = s - d.target[p];
    loss += e * e;
    if (grad) {
      const g = 2 * e * s * (1 - s) / scale / d.n;
      for (let k = a; k < b; k++) grad[d.idx[k]] += g * d.coef[k];
    }
  }
  return loss / d.n;
}

function main() {
  const opts = parse(process.argv.slice(2));
  const A = require(ENGINE);
  const source = fs.readFileSync(ENGINE, 'utf8');
  const ep = readParams(source);
  const T = Tracer(A, ep), L = T.layout, theta0 = flatten(ep, L);
  const train = Dataset(), val = Dataset();
  let checked = 0, worst = 0;
  const load = (file, into, share) => {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    if (!lines[lines.length - 1]) lines.pop(); else lines.pop();   // a partly written last line
    const n = Math.min(lines.length, opts.limit), cut = share ? Math.floor(n * (1 - share)) : n;
    for (let i = 0; i < n; i++) {
      const parts = lines[i].split('|');
      if (parts.length !== 3) continue;
      const score = Number(parts[1]), result = Number(parts[2]);
      if (!Number.isFinite(score) || Math.abs(score) >= 3000 || !(result === 0 || result === 0.5 || result === 1)) continue;
      const pos = new A.Position(parts[0].trim());
      const t = T.trace(pos, theta0);
      if (checked < 5000) {
        // The engine rounds the king shield and the final score.
        const white = pos.side === A.WHITE ? 1 : -1, diff = Math.abs(t.value - white * A.evaluateClassical(pos));
        worst = Math.max(worst, diff); checked++;
        if (diff > 2) throw new Error('the tuner reads ' + parts[0].trim() + ' as ' + t.value.toFixed(1) + ' but the engine scores it ' + white * A.evaluateClassical(pos));
      }
      const y = opts.lambda * sigmoid(score / 400) + (1 - opts.lambda) * result;
      ((share && i >= cut) ? val : into).push(t, y);
    }
  };
  const started = Date.now();
  for (const file of opts.files) load(file, train, opts.valfile ? 0 : 0.02);
  if (opts.valfile) load(opts.valfile, val, 0);
  const tr = train.finish(), va = val.finish();
  console.log(`${tr.n} training and ${va.n} validation positions, ${L.n} weights (read in ${((Date.now() - started) / 1000).toFixed(0)}s; ` +
    `tuner matches the engine within ${worst.toFixed(2)} on ${checked} positions)`);
  if (!va.n) throw new Error('no validation positions');

  // Fit K to the current weights (golden-section search on the training loss).
  let scale = opts.scale;
  if (!scale) {
    let lo = 100, hi = 1000;
    const g = (Math.sqrt(5) - 1) / 2;
    while (hi - lo > 1) {
      const x1 = hi - g * (hi - lo), x2 = lo + g * (hi - lo);
      if (pass(tr, theta0, x1) < pass(tr, theta0, x2)) hi = x2; else lo = x1;
    }
    scale = Math.round((lo + hi) / 2);
  }
  const theta = Float64Array.from(theta0), m = new Float64Array(L.n), v = new Float64Array(L.n), grad = new Float64Array(L.n);
  let best = { loss: pass(va, theta, scale), theta: Float64Array.from(theta), iteration: 0 };
  console.log(`K = ${scale}; start: training ${pass(tr, theta, scale).toFixed(6)}, validation ${best.loss.toFixed(6)}`);
  const b1 = 0.9, b2 = 0.999;
  for (let it = 1; it <= opts.iterations; it++) {
    grad.fill(0);
    const loss = pass(tr, theta, scale, grad);
    const lr = opts.lr * 0.5 * (1 + Math.cos(Math.PI * (it - 1) / opts.iterations));
    for (let i = 0; i < L.n; i++) {
      const g = grad[i] + 2 * opts.reg * (theta[i] - theta0[i]);
      m[i] = b1 * m[i] + (1 - b1) * g;
      v[i] = b2 * v[i] + (1 - b2) * g * g;
      if (v[i] > 0) theta[i] -= lr * (m[i] / (1 - Math.pow(b1, it))) / (Math.sqrt(v[i] / (1 - Math.pow(b2, it))) + 1e-12);
    }
    if (it % 25 === 0 || it === opts.iterations) {
      const vl = pass(va, theta, scale);
      const mark = vl < best.loss ? ' *' : '';
      if (vl < best.loss) best = { loss: vl, theta: Float64Array.from(theta), iteration: it };
      if (it % 100 === 0 || it === opts.iterations) console.log(`iteration ${it}: training ${loss.toFixed(6)}, validation ${vl.toFixed(6)}${mark}`);
    }
  }
  const fitted = unflatten(best.theta, ep, L);
  const rounded = flatten(fitted, L);
  console.log(`best iteration ${best.iteration}: validation ${best.loss.toFixed(6)}, ${pass(va, rounded, scale).toFixed(6)} with whole centipawns`);
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(fitted) + '\n');
  if (opts.write) {
    fs.writeFileSync(ENGINE, replaceParams(source, fitted));
    console.log('wrote the fitted weights to ' + path.relative(process.cwd(), ENGINE) + '; run npm run build');
  }
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exit(1); }
}
module.exports = { readParams, formatParams, replaceParams, layout, flatten, unflatten, Tracer, parse };
