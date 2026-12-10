#!/usr/bin/env node
/* ============================================================
   Arbiter 3.0 - a chess engine written from scratch.

   No external engine code or dependencies. Optional neural evaluation.
   0x88 board, alpha-beta search with transposition table,
   null-move pruning, late move reductions, static exchange
   evaluation, quiescence search, classical and trainable evaluation.

   UCI engine:  node arbiter-engine.js
   Library:     const E = require('./arbiter-engine.js')

   MIT licensed. See LICENSE.
   ============================================================ */

function ChessCore(scope, config) {
  'use strict';
  var G = scope || ((typeof self !== 'undefined') ? self : globalThis);
  // config.ttBits sizes the transposition table: 2^ttBits slots of two entries,
  // 28 bytes per slot (21 -> 58 MB). Browsers use smaller tables per engine.
  config = config || {};

  var EMPTY = 0;
  var P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;
  var WHITE = 0, BLACK = 8;

  var KNIGHT_OFF = [-33, -31, -18, -14, 14, 18, 31, 33];
  var BISHOP_OFF = [-17, -15, 15, 17];
  var ROOK_OFF = [-16, -1, 1, 16];
  var KING_OFF = [-17, -16, -15, -1, 1, 15, 16, 17];

  var CW_K = 1, CW_Q = 2, CB_K = 4, CB_Q = 8;

  function mk(from, to, promo, cap, ep, castle, dbl) {
    return from | (to << 7) | (promo << 14) | (cap << 18) | (ep << 22) | (castle << 23) | (dbl << 24);
  }
  function mFrom(m) { return m & 127; }
  function mTo(m) { return (m >> 7) & 127; }
  function mPromo(m) { return (m >> 14) & 15; }
  function mCap(m) { return (m >> 18) & 15; }
  function mEp(m) { return (m >> 22) & 1; }
  function mCastle(m) { return (m >> 23) & 1; }
  function mDbl(m) { return (m >> 24) & 1; }
  function onBoard(sq) { return (sq & 0x88) === 0; }

  // Fixed-seed Zobrist keys make hashes, search order and training runs
  // reproducible across processes. Two 32-bit halves form a 64-bit key:
  // the low half indexes tables, the high half verifies entries.
  var zobristState = 0x2545F491;
  function rnd32() {
    zobristState = (zobristState + 0x6D2B79F5) >>> 0;
    var t = zobristState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }
  var ZP = [], ZP2 = [];
  for (var zi = 0; zi < 16; zi++) {
    ZP[zi] = new Uint32Array(256); ZP2[zi] = new Uint32Array(256);
    for (var zs = 0; zs < 256; zs++) { ZP[zi][zs] = rnd32(); ZP2[zi][zs] = rnd32(); }
  }
  var ZSIDE = rnd32(), ZSIDE2 = rnd32();
  var ZCASTLE = new Uint32Array(16), ZCASTLE2 = new Uint32Array(16);
  for (var zc = 0; zc < 16; zc++) { ZCASTLE[zc] = rnd32(); ZCASTLE2[zc] = rnd32(); }
  var ZEP = new Uint32Array(256), ZEP2 = new Uint32Array(256);
  for (var ze = 0; ze < 256; ze++) { ZEP[ze] = rnd32(); ZEP2[ze] = rnd32(); }

  function algToSq(a) { return (a.charCodeAt(1) - 49) * 16 + (a.charCodeAt(0) - 97); }
  function sqToAlg(sq) { return String.fromCharCode(97 + (sq & 15)) + String.fromCharCode(49 + (sq >> 4)); }
  function pieceChar(p) {
    var c = ' pnbrqk'[p & 7];
    return (p & BLACK) ? c : c.toUpperCase();
  }

  /* ===================== Position ===================== */
  function Position(fen) {
    this.board = new Int8Array(128);
    this.side = WHITE;
    this.castling = 0;
    this.ep = -1;
    this.half = 0;
    this.full = 1;
    this.kings = [-1, -1];
    this.pieces = 0;      // pieces on the board, kings included
    this.hash = 0;
    this.hash2 = 0;
    this.pawnHash = 0;   // pawns only, for the correction history
    this.history = [];
    this.repList = [];
    // Neural accumulators indexed by ply (history length); see accumulatorFor.
    this.accW = []; this.accB = []; this.accVer = [];
    this.setFen(fen || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  }

  Position.prototype.setFen = function (fen) {
    this.board.fill(0);
    this.pieces = 0;
    var parts = fen.trim().split(/\s+/);
    var rows = parts[0].split('/');
    var map = { p: P | BLACK, n: N | BLACK, b: B | BLACK, r: R | BLACK, q: Q | BLACK, k: K | BLACK, P: P, N: N, B: B, R: R, Q: Q, K: K };
    for (var r = 0; r < 8; r++) {
      var row = rows[r], file = 0, rank = 7 - r;
      for (var i = 0; i < row.length; i++) {
        var ch = row[i];
        if (ch >= '1' && ch <= '8') { file += +ch; continue; }
        var sq = rank * 16 + file;
        this.board[sq] = map[ch];
        this.pieces++;
        if (map[ch] === K) this.kings[0] = sq;
        if (map[ch] === (K | BLACK)) this.kings[1] = sq;
        file++;
      }
    }
    this.side = parts[1] === 'b' ? BLACK : WHITE;
    this.castling = 0;
    if (parts[2] && parts[2] !== '-') {
      if (parts[2].indexOf('K') >= 0) this.castling |= CW_K;
      if (parts[2].indexOf('Q') >= 0) this.castling |= CW_Q;
      if (parts[2].indexOf('k') >= 0) this.castling |= CB_K;
      if (parts[2].indexOf('q') >= 0) this.castling |= CB_Q;
    }
    this.ep = (parts[3] && parts[3] !== '-') ? algToSq(parts[3]) : -1;
    this.half = parts[4] ? +parts[4] : 0;
    this.full = parts[5] ? +parts[5] : 1;
    this.history = [];
    this.accVer = [];
    this.hash = this.computeHash();
    this.hash2 = this.computeHash2();
    this.pawnHash = this.computePawnHash();
    this.repList = [this.hash];
  };

  Position.prototype.fen = function () {
    var s = '';
    for (var r = 7; r >= 0; r--) {
      var empty = 0;
      for (var f = 0; f < 8; f++) {
        var p = this.board[r * 16 + f];
        if (!p) { empty++; continue; }
        if (empty) { s += empty; empty = 0; }
        s += pieceChar(p);
      }
      if (empty) s += empty;
      if (r) s += '/';
    }
    s += this.side === WHITE ? ' w ' : ' b ';
    var c = '';
    if (this.castling & CW_K) c += 'K';
    if (this.castling & CW_Q) c += 'Q';
    if (this.castling & CB_K) c += 'k';
    if (this.castling & CB_Q) c += 'q';
    s += c || '-';
    s += ' ' + (this.ep >= 0 ? sqToAlg(this.ep) : '-');
    s += ' ' + this.half + ' ' + this.full;
    return s;
  };

  Position.prototype.computeHash = function () {
    var h = 0;
    for (var sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      var p = this.board[sq];
      if (p) h ^= ZP[p][sq];
    }
    if (this.side === BLACK) h ^= ZSIDE;
    h ^= ZCASTLE[this.castling];
    if (this.ep >= 0) h ^= ZEP[this.ep];
    return h >>> 0;
  };

  Position.prototype.computePawnHash = function () {
    var h = 0;
    for (var sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      var p = this.board[sq];
      if ((p & 7) === P) h ^= ZP[p][sq];
    }
    return h >>> 0;
  };

  Position.prototype.computeHash2 = function () {
    var h = 0;
    for (var sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      var p = this.board[sq];
      if (p) h ^= ZP2[p][sq];
    }
    if (this.side === BLACK) h ^= ZSIDE2;
    h ^= ZCASTLE2[this.castling];
    if (this.ep >= 0) h ^= ZEP2[this.ep];
    return h >>> 0;
  };

  Position.prototype.attacked = function (sq, byColor) {
    var t, i, d, p, bd = this.board;
    if (byColor === WHITE) {
      t = sq - 15; if (onBoard(t) && bd[t] === P) return true;
      t = sq - 17; if (onBoard(t) && bd[t] === P) return true;
    } else {
      t = sq + 15; if (onBoard(t) && bd[t] === (P | BLACK)) return true;
      t = sq + 17; if (onBoard(t) && bd[t] === (P | BLACK)) return true;
    }
    for (i = 0; i < 8; i++) { t = sq + KNIGHT_OFF[i]; if (onBoard(t) && bd[t] === (N | byColor)) return true; }
    for (i = 0; i < 8; i++) { t = sq + KING_OFF[i]; if (onBoard(t) && bd[t] === (K | byColor)) return true; }
    for (i = 0; i < 4; i++) {
      d = BISHOP_OFF[i]; t = sq + d;
      while (onBoard(t)) {
        p = bd[t];
        if (p) { if (p === (B | byColor) || p === (Q | byColor)) return true; break; }
        t += d;
      }
    }
    for (i = 0; i < 4; i++) {
      d = ROOK_OFF[i]; t = sq + d;
      while (onBoard(t)) {
        p = bd[t];
        if (p) { if (p === (R | byColor) || p === (Q | byColor)) return true; break; }
        t += d;
      }
    }
    return false;
  };

  Position.prototype.inCheck = function (color) {
    var k = this.kings[color === WHITE ? 0 : 1];
    return k >= 0 && this.attacked(k, color ^ BLACK);
  };

  Position.prototype.genMoves = function (capturesOnly) {
    var out = [], bd = this.board;
    var us = this.side, them = us ^ BLACK;
    for (var sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      var pc = bd[sq];
      if (!pc || (pc & BLACK) !== us) continue;
      var type = pc & 7, i, t, tp, d, offs;

      if (type === P) {
        var dir = us === WHITE ? 16 : -16;
        var startRank = us === WHITE ? 1 : 6;
        var promoRank = us === WHITE ? 6 : 1;
        var rank = sq >> 4;
        for (i = 0; i < 2; i++) {
          t = sq + dir - 1 + 2 * i;
          if (!onBoard(t)) continue;
          tp = bd[t];
          if (tp && (tp & BLACK) === them) {
            if (rank === promoRank) {
              out.push(mk(sq, t, Q, tp, 0, 0, 0)); out.push(mk(sq, t, R, tp, 0, 0, 0));
              out.push(mk(sq, t, B, tp, 0, 0, 0)); out.push(mk(sq, t, N, tp, 0, 0, 0));
            } else out.push(mk(sq, t, 0, tp, 0, 0, 0));
          } else if (!tp && t === this.ep) {
            out.push(mk(sq, t, 0, P | them, 1, 0, 0));
          }
        }
        if (capturesOnly) {
          t = sq + dir;
          if (rank === promoRank && onBoard(t) && !bd[t]) out.push(mk(sq, t, Q, 0, 0, 0, 0));
          continue;
        }
        t = sq + dir;
        if (onBoard(t) && !bd[t]) {
          if (rank === promoRank) {
            out.push(mk(sq, t, Q, 0, 0, 0, 0)); out.push(mk(sq, t, R, 0, 0, 0, 0));
            out.push(mk(sq, t, B, 0, 0, 0, 0)); out.push(mk(sq, t, N, 0, 0, 0, 0));
          } else {
            out.push(mk(sq, t, 0, 0, 0, 0, 0));
            var t2 = sq + dir * 2;
            if (rank === startRank && !bd[t2]) out.push(mk(sq, t2, 0, 0, 0, 0, 1));
          }
        }
        continue;
      }

      if (type === N || type === K) {
        offs = type === N ? KNIGHT_OFF : KING_OFF;
        for (i = 0; i < 8; i++) {
          t = sq + offs[i];
          if (!onBoard(t)) continue;
          tp = bd[t];
          if (tp && (tp & BLACK) === us) continue;
          if (capturesOnly && !tp) continue;
          out.push(mk(sq, t, 0, tp, 0, 0, 0));
        }
        continue;
      }

      offs = type === B ? BISHOP_OFF : (type === R ? ROOK_OFF : KING_OFF);
      for (i = 0; i < offs.length; i++) {
        d = offs[i]; t = sq + d;
        while (onBoard(t)) {
          tp = bd[t];
          if (tp) { if ((tp & BLACK) === them) out.push(mk(sq, t, 0, tp, 0, 0, 0)); break; }
          if (!capturesOnly) out.push(mk(sq, t, 0, 0, 0, 0, 0));
          t += d;
        }
      }
    }

    if (!capturesOnly) {
      if (us === WHITE) {
        if ((this.castling & CW_K) && !bd[0x05] && !bd[0x06] && bd[0x07] === R && bd[0x04] === K &&
          !this.attacked(0x04, BLACK) && !this.attacked(0x05, BLACK) && !this.attacked(0x06, BLACK))
          out.push(mk(0x04, 0x06, 0, 0, 0, 1, 0));
        if ((this.castling & CW_Q) && !bd[0x03] && !bd[0x02] && !bd[0x01] && bd[0x00] === R && bd[0x04] === K &&
          !this.attacked(0x04, BLACK) && !this.attacked(0x03, BLACK) && !this.attacked(0x02, BLACK))
          out.push(mk(0x04, 0x02, 0, 0, 0, 1, 0));
      } else {
        if ((this.castling & CB_K) && !bd[0x75] && !bd[0x76] && bd[0x77] === (R | BLACK) && bd[0x74] === (K | BLACK) &&
          !this.attacked(0x74, WHITE) && !this.attacked(0x75, WHITE) && !this.attacked(0x76, WHITE))
          out.push(mk(0x74, 0x76, 0, 0, 0, 1, 0));
        if ((this.castling & CB_Q) && !bd[0x73] && !bd[0x72] && !bd[0x71] && bd[0x70] === (R | BLACK) && bd[0x74] === (K | BLACK) &&
          !this.attacked(0x74, WHITE) && !this.attacked(0x73, WHITE) && !this.attacked(0x72, WHITE))
          out.push(mk(0x74, 0x72, 0, 0, 0, 1, 0));
      }
    }
    return out;
  };

  Position.prototype.legalMoves = function () {
    var ms = this.genMoves(false), res = [];
    for (var i = 0; i < ms.length; i++) {
      if (this.makeMove(ms[i])) { this.unmakeMove(); res.push(ms[i]); }
    }
    return res;
  };

  Position.prototype.makeMove = function (m) {
    var from = mFrom(m), to = mTo(m), bd = this.board;
    var pc = bd[from], us = pc & BLACK, them = us ^ BLACK, type = pc & 7;

    this.history.push({
      move: m, piece: pc, castling: this.castling, ep: this.ep, half: this.half,
      hash: this.hash, hash2: this.hash2, pawn: this.pawnHash, kw: this.kings[0], kb: this.kings[1], full: this.full
    });

    var h = this.hash, h2 = this.hash2, ph = this.pawnHash;
    if (this.ep >= 0) { h ^= ZEP[this.ep]; h2 ^= ZEP2[this.ep]; }
    h ^= ZCASTLE[this.castling]; h2 ^= ZCASTLE2[this.castling];

    if (mEp(m)) {
      var capSq = to + (us === WHITE ? -16 : 16);
      h ^= ZP[bd[capSq]][capSq]; h2 ^= ZP2[bd[capSq]][capSq]; ph ^= ZP[bd[capSq]][capSq];
      bd[capSq] = EMPTY;
      this.pieces--;
    } else if (mCap(m)) {
      h ^= ZP[bd[to]][to]; h2 ^= ZP2[bd[to]][to];
      if ((bd[to] & 7) === P) ph ^= ZP[bd[to]][to];
      this.pieces--;
    }

    h ^= ZP[pc][from]; h2 ^= ZP2[pc][from];
    bd[from] = EMPTY;
    var placed = mPromo(m) ? (mPromo(m) | us) : pc;
    bd[to] = placed;
    h ^= ZP[placed][to]; h2 ^= ZP2[placed][to];
    if (type === P) { ph ^= ZP[pc][from]; if (placed === pc) ph ^= ZP[pc][to]; }

    if (type === K) {
      this.kings[us === WHITE ? 0 : 1] = to;
      if (mCastle(m)) {
        var rf, rt;
        if (to === 0x06) { rf = 0x07; rt = 0x05; }
        else if (to === 0x02) { rf = 0x00; rt = 0x03; }
        else if (to === 0x76) { rf = 0x77; rt = 0x75; }
        else { rf = 0x70; rt = 0x73; }
        var rp = bd[rf];
        h ^= ZP[rp][rf]; h2 ^= ZP2[rp][rf];
        bd[rf] = EMPTY;
        bd[rt] = rp;
        h ^= ZP[rp][rt]; h2 ^= ZP2[rp][rt];
      }
    }

    if (from === 0x04 || to === 0x04) this.castling &= ~(CW_K | CW_Q);
    if (from === 0x74 || to === 0x74) this.castling &= ~(CB_K | CB_Q);
    if (from === 0x00 || to === 0x00) this.castling &= ~CW_Q;
    if (from === 0x07 || to === 0x07) this.castling &= ~CW_K;
    if (from === 0x70 || to === 0x70) this.castling &= ~CB_Q;
    if (from === 0x77 || to === 0x77) this.castling &= ~CB_K;
    h ^= ZCASTLE[this.castling]; h2 ^= ZCASTLE2[this.castling];

    this.ep = mDbl(m) ? (from + (us === WHITE ? 16 : -16)) : -1;
    if (this.ep >= 0) { h ^= ZEP[this.ep]; h2 ^= ZEP2[this.ep]; }

    this.half = (type === P || mCap(m)) ? 0 : this.half + 1;
    if (us === BLACK) this.full++;

    this.side = them;
    // Whatever accumulator this ply held belonged to a different move.
    this.accVer[this.history.length] = -1;
    h ^= ZSIDE; h2 ^= ZSIDE2;
    this.hash = h >>> 0;
    this.hash2 = h2 >>> 0;
    this.pawnHash = ph >>> 0;
    this.repList.push(this.hash);

    if (this.attacked(this.kings[us === WHITE ? 0 : 1], them)) {
      this.unmakeMove();
      return false;
    }
    return true;
  };

  Position.prototype.unmakeMove = function () {
    var rec = this.history.pop();
    if (!rec) return;
    var m = rec.move, from = mFrom(m), to = mTo(m), bd = this.board;
    var placed = bd[to], us = placed & BLACK;

    this.side = us;
    bd[from] = mPromo(m) ? (P | us) : placed;
    bd[to] = EMPTY;

    if (mEp(m)) {
      bd[to + (us === WHITE ? -16 : 16)] = P | (us ^ BLACK);
      this.pieces++;
    } else if (mCap(m)) {
      bd[to] = mCap(m);
      this.pieces++;
    }

    if (mCastle(m)) {
      var rf, rt;
      if (to === 0x06) { rf = 0x07; rt = 0x05; }
      else if (to === 0x02) { rf = 0x00; rt = 0x03; }
      else if (to === 0x76) { rf = 0x77; rt = 0x75; }
      else { rf = 0x70; rt = 0x73; }
      bd[rf] = bd[rt];
      bd[rt] = EMPTY;
    }

    this.castling = rec.castling;
    this.ep = rec.ep;
    this.half = rec.half;
    this.full = rec.full;
    this.hash = rec.hash;
    this.hash2 = rec.hash2;
    this.pawnHash = rec.pawn;
    this.kings[0] = rec.kw;
    this.kings[1] = rec.kb;
    if (this.repList.length > 1) this.repList.pop();
  };

  Position.prototype.clone = function () { return new Position(this.fen()); };

  /* ===================== Evaluation ===================== */
  var VAL = [0, 100, 320, 330, 500, 900, 20000];
  var SEE_VAL = [0, 100, 320, 330, 500, 900, 10000];
  var PHASE_W = [0, 0, 1, 1, 2, 4, 0];
  var TOTAL_PHASE = 24;

  function flipTable(t) {
    var o = new Int16Array(64);
    for (var r = 0; r < 8; r++)
      for (var f = 0; f < 8; f++)
        o[r * 8 + f] = t[(7 - r) * 8 + f];
    return o;
  }

  // Evaluation weights: middlegame (Mg) and endgame (Eg) values in
  // centipawns, blended by game phase. Piece-square tables are from White's
  // side with rank 8 first. tools/tune.js fits them to self-play positions
  // and rewrites this block.
  // EVAL-PARAMS-BEGIN
  var EVAL_PARAMS = {
    "materialMg": [0, 83, 340, 346, 459, 950, 0],
    "materialEg": [0, 98, 321, 335, 550, 969, 0],
    "pstMg": [
      [],
      [0, 0, 0, 0, 0, 0, 0, 0,
       46, 58, 60, 71, 56, 23, 23, 81,
       0, 6, 39, 33, 55, 7, -5, 23,
       5, 12, 10, 18, 32, 2, 12, -3,
       -12, 1, 10, 14, 21, 4, -7, -15,
       -4, 5, 4, -14, -1, -9, -4, -9,
       -9, 19, 2, -17, -6, 10, 12, -8,
       0, 0, 0, 0, 0, 0, 0, 0],
      [-82, -47, -27, -27, -26, -44, -38, -67,
       -45, -11, -13, 2, 33, -1, 0, -30,
       -17, -16, 0, -1, 44, -1, 24, 6,
       -10, -6, 6, 19, 12, 17, 0, 5,
       -13, -4, 0, 6, 9, 7, 14, -6,
       -37, -4, -10, -6, 12, -3, 8, -29,
       -40, -27, -22, -10, 8, -22, -9, -26,
       -35, -31, -29, -20, -16, -42, -29, -36],
      [-17, -28, -16, -17, 5, -46, -40, -29,
       -23, -20, -7, -20, -1, 12, -11, -36,
       -27, -20, -4, 21, 29, 20, 23, -28,
       -14, 8, 39, 33, 13, -2, 6, -2,
       -20, -26, 23, 16, 25, 7, -6, 20,
       -8, 30, -4, 7, 4, 13, 16, -17,
       22, 13, 12, 2, 8, -2, 17, 44,
       15, -50, -10, -29, -13, -15, -15, -2],
      [35, 1, -7, -4, 29, 20, 32, -11,
       -13, -22, 40, 27, 5, 35, 21, -6,
       -15, -2, 33, 22, 12, 3, 12, 0,
       -36, 7, 25, 9, 11, 35, -7, -17,
       -29, -23, -5, 1, -17, -24, -21, -30,
       -13, -11, 5, 6, -15, -7, -28, -33,
       -24, -4, -7, -8, 21, 2, -15, -10,
       -11, 1, 6, 12, 13, 9, -9, -12],
      [15, 1, -14, 14, 18, 4, 16, -3,
       -18, -21, -27, 23, 9, 26, 15, 26,
       -16, -5, 13, 33, 35, -2, 23, 5,
       -13, -3, -33, -11, 14, 4, -16, 4,
       6, -16, -7, -6, -7, -2, -1, -23,
       -19, -7, -11, 4, -8, 6, 5, -20,
       -35, 12, 5, 1, 12, 4, -14, -14,
       -47, -9, 13, 0, -12, -30, -16, -15],
      [-31, -24, -28, -42, -42, -36, -38, -30,
       -25, -35, -25, -48, -49, -35, -37, -30,
       -28, -34, -34, -38, -64, -44, -42, -20,
       -22, -23, -44, -79, -58, -53, -52, -49,
       -24, -17, -13, -64, -52, -13, -16, -16,
       1, -1, -40, -13, -27, -18, 19, -42,
       -9, 26, 5, -7, -11, 1, 28, 21,
       -14, 32, 14, -22, 6, -3, 33, 21]
    ],
    "pstEg": [
      [],
      [0, 0, 0, 0, 0, 0, 0, 0,
       76, 71, 103, 99, 93, 79, 79, 90,
       67, 54, 57, 50, 30, 43, 51, 47,
       34, 36, 26, 35, 23, 23, 26, 33,
       32, 23, 15, -4, 8, 19, 24, 20,
       24, 16, 9, 24, 3, 16, 7, 14,
       16, 9, 15, 8, 8, 8, 12, 15,
       0, 0, 0, 0, 0, 0, 0, 0],
      [-94, -56, -22, -7, -14, -3, -33, -57,
       0, -11, 0, -22, -3, 13, -14, -61,
       -22, 3, -6, 14, 6, 4, 5, -18,
       -13, 2, 14, 15, 31, 16, -6, -9,
       -4, -35, 28, 13, 12, 17, 1, 4,
       -16, -3, -5, 16, -3, -9, -15, -3,
       -26, -31, -3, 8, -8, -21, -32, -50,
       -48, -23, -25, -33, -35, -36, -58, -35],
      [11, -10, -20, -20, -2, -9, -21, -30,
       -31, -3, 10, -13, 2, 11, 9, -22,
       -2, -11, 11, 9, 1, 19, 2, -7,
       -15, 14, -4, 5, 16, 1, 18, -3,
       -35, 25, 16, 11, -2, 25, 6, 3,
       10, -9, 26, 7, 3, -1, 7, -11,
       -12, -4, -21, -2, -9, -3, -12, -24,
       -16, -3, -9, -5, 3, -7, 3, -3],
      [15, 17, 5, 24, 17, 1, 21, 9,
       11, 16, -3, 2, 8, -2, -2, 9,
       13, 5, -10, 13, 9, 13, 0, 5,
       14, 4, 8, 4, 6, -7, 6, 18,
       -2, 12, 12, 5, 5, 16, 9, 6,
       -17, -2, -4, -2, -5, -2, -9, -9,
       3, -3, -10, 3, -21, -12, -8, -17,
       -8, -8, -14, -21, -16, -21, -11, -14],
      [2, -1, 2, 3, 4, 4, -7, -15,
       -17, 18, 20, 23, 19, 8, -11, 6,
       -14, 3, 8, 19, 8, 18, 1, 4,
       -6, 9, 27, 28, 15, 37, 46, 1,
       -5, 23, -7, 9, -6, 19, 9, 8,
       1, 20, 11, 3, -7, -5, -7, -18,
       2, -32, -28, -11, -29, -31, -26, -21,
       -30, -30, -28, -42, -49, -24, -23, -30],
      [-49, 7, 4, -7, 0, -2, -10, -54,
       -5, 36, 33, 14, -17, 11, 43, -8,
       0, 16, 23, 29, 16, 10, 43, -17,
       -27, -16, 5, 25, 27, 20, 3, -18,
       -30, -37, 0, 19, 16, -5, -22, -40,
       -61, -30, -10, -5, 4, -4, -27, -31,
       -25, -34, -30, -16, -19, -18, -29, -45,
       -11, -29, -32, -43, -46, -36, -38, -57]
    ],
    "passedMg": [0, 14, 12, 8, 28, 55, 116, 0],
    "passedEg": [0, -3, 10, 23, 49, 89, 120, 0],
    "passedKing": [3],
    "doubled": [-7, -12],
    "isolated": [-9, -15],
    "pawnProtected": [12, 4],
    "mobilityKnightMg": [-29, -16, -8, -3, 5, 11, 16, 25, 48],
    "mobilityKnightEg": [-51, -26, 7, 13, 18, 26, 20, 21, -2],
    "mobilityBishopMg": [-16, -2, 5, 8, 13, 15, 18, 20, 19, 31, 29, 38, 26, 28],
    "mobilityBishopEg": [-25, 0, -2, 19, 25, 21, 30, 29, 29, 31, 31, 22, 22, 30],
    "mobilityRookMg": [-19, -8, -1, 1, 3, 4, 6, 12, 12, 11, 11, 15, 17, 40, 25],
    "mobilityRookEg": [-19, -15, -3, 10, 20, 22, 26, 33, 38, 44, 47, 52, 56, 46, 55],
    "mobilityQueenMg": [-1, 2, 4, 3, 2, 5, 5, 7, 12, 13, 14, 13, 5, 8, 17, 11, 29, 30, 27, 34, 40, 35, 29, 23, 28, 20, 28, 21],
    "mobilityQueenEg": [-28, -14, -20, 13, 8, -2, 5, 31, 35, 37, 37, 53, 65, 66, 64, 70, 59, 50, 55, 50, 46, 29, 46, 17, 31, 22, 51, 39],
    "outpostKnight": [14, 23],
    "outpostBishop": [14, 4],
    "rookOpen": [33, -2],
    "rookSemiOpen": [18, 7],
    "rookSeventh": [36, 0],
    "kingShield": [6, 3, -19],
    "bishopPair": [25, 53],
    "kingDanger": [9, 0, 10, 1, 9, 11, 21, 29, 19, 30, 13, 48, 51, 71, 62, 41, 81, 90, 88, 86,
      114, 119, 137, 134, 156, 146, 191, 212, 228, 219, 250, 272, 286, 303, 321, 340, 360, 380, 398, 423,
      444, 467, 490, 514, 538, 563, 588, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600,
      600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600, 600],
    "pawnPhalanx": [3, 2],
    "passedBlocked": [-10, -5],
    "threatByPawnMg": [0, 0, -58, -42, -52, -54, 0],
    "threatByPawnEg": [0, 0, -33, -47, -38, -12, 0],
    "minorBehindPawn": [2, 6],
    "bishopPawns": [-3, -5],
    "hangingMg": [0, -13, -21, -21, -20, 2, 0],
    "hangingEg": [0, -32, -30, -23, -15, 3, 0],
    "threatByMinorMg": [0, 3, -15, -22, -51, -45, 0],
    "threatByMinorEg": [0, -7, -23, -21, -12, -15, 0],
    "threatByRookMg": [0, 8, -9, -15, 2, -65, 0],
    "threatByRookEg": [0, -13, -8, -15, 1, -31, 0],
    "passedFreeMg": [0, 8, -11, -13, -18, 14, 24, 0],
    "passedFreeEg": [0, 7, 6, 26, 42, 64, 75, 0],
    "safeCheckMg": [0, 0, 45, 6, 36, 19, 0],
    "safeCheckEg": [0, 0, -3, 12, 6, 8, 0],
    "tempo": [16]
  };
  // EVAL-PARAMS-END

  var EP = EVAL_PARAMS;
  var MAT_MG = EP.materialMg, MAT_EG = EP.materialEg;
  var PST_MG = [], PST_EG = [];
  for (var pstType = P; pstType <= K; pstType++) {
    PST_MG[pstType] = flipTable(EP.pstMg[pstType]);
    PST_EG[pstType] = flipTable(EP.pstEg[pstType]);
  }
  var PASSED_MG = EP.passedMg, PASSED_EG = EP.passedEg, PASSED_KING = EP.passedKing[0];
  var DOUBLED_MG = EP.doubled[0], DOUBLED_EG = EP.doubled[1];
  var ISOLATED_MG = EP.isolated[0], ISOLATED_EG = EP.isolated[1];
  var PROTECTED_MG = EP.pawnProtected[0], PROTECTED_EG = EP.pawnProtected[1];
  // mobility bonuses, indexed by number of safe squares
  var MOB_N_MG = EP.mobilityKnightMg, MOB_N_EG = EP.mobilityKnightEg;
  var MOB_B_MG = EP.mobilityBishopMg, MOB_B_EG = EP.mobilityBishopEg;
  var MOB_R_MG = EP.mobilityRookMg, MOB_R_EG = EP.mobilityRookEg;
  var MOB_Q_MG = EP.mobilityQueenMg, MOB_Q_EG = EP.mobilityQueenEg;
  var OUTPOST_N_MG = EP.outpostKnight[0], OUTPOST_N_EG = EP.outpostKnight[1];
  var OUTPOST_B_MG = EP.outpostBishop[0], OUTPOST_B_EG = EP.outpostBishop[1];
  var ROOK_OPEN_MG = EP.rookOpen[0], ROOK_OPEN_EG = EP.rookOpen[1];
  var ROOK_SEMI_MG = EP.rookSemiOpen[0], ROOK_SEMI_EG = EP.rookSemiOpen[1];
  var ROOK_7TH_MG = EP.rookSeventh[0], ROOK_7TH_EG = EP.rookSeventh[1];
  var SHIELD_NEAR = EP.kingShield[0], SHIELD_FAR = EP.kingShield[1], SHIELD_OPEN = EP.kingShield[2];
  var BISHOP_PAIR_MG = EP.bishopPair[0], BISHOP_PAIR_EG = EP.bishopPair[1];
  // king danger by attack units (ATT_WEIGHT below)
  var KING_DANGER = new Int16Array(EP.kingDanger);
  var PHALANX_MG = EP.pawnPhalanx[0], PHALANX_EG = EP.pawnPhalanx[1];
  var PASSED_BLOCKED_MG = EP.passedBlocked[0], PASSED_BLOCKED_EG = EP.passedBlocked[1];
  // a piece standing where an enemy pawn attacks it, by piece type
  var THREAT_PAWN_MG = EP.threatByPawnMg, THREAT_PAWN_EG = EP.threatByPawnEg;
  var MINOR_BEHIND_PAWN_MG = EP.minorBehindPawn[0], MINOR_BEHIND_PAWN_EG = EP.minorBehindPawn[1];
  // per own pawn on the bishop's square colour
  var BISHOP_PAWNS_MG = EP.bishopPawns[0], BISHOP_PAWNS_EG = EP.bishopPawns[1];
  // by the attacked piece's type: attacked and not defended; attacked by a
  // knight or bishop; attacked by a rook
  var HANGING_MG = EP.hangingMg, HANGING_EG = EP.hangingEg;
  var THREAT_MINOR_MG = EP.threatByMinorMg, THREAT_MINOR_EG = EP.threatByMinorEg;
  var THREAT_ROOK_MG = EP.threatByRookMg, THREAT_ROOK_EG = EP.threatByRookEg;
  // passed pawn whose next square is empty and not attacked, by rank
  var PASSED_FREE_MG = EP.passedFreeMg, PASSED_FREE_EG = EP.passedFreeEg;
  // per square from which a piece of this type could check the enemy king
  // without being taken
  var SAFE_CHECK_MG = EP.safeCheckMg, SAFE_CHECK_EG = EP.safeCheckEg;
  var TEMPO = EP.tempo[0];

  var ATT_WEIGHT = [0, 0, 2, 2, 3, 5, 0];

  function fileOf(sq) { return sq & 15; }
  function rankOf(sq) { return sq >> 4; }
  function sqDist(a, b) {
    var df = Math.abs(fileOf(a) - fileOf(b)), dr = Math.abs(rankOf(a) - rankOf(b));
    return df > dr ? df : dr;
  }
  function centerDist(sq) {
    var f = fileOf(sq), r = rankOf(sq);
    var df = f < 4 ? 3 - f : f - 4;
    var dr = r < 4 ? 3 - r : r - 4;
    return df > dr ? df : dr;
  }

  // scratch buffers reused every eval to avoid allocation
  var wPawnAtt = new Int8Array(128);
  var bPawnAtt = new Int8Array(128);
  // squares each side attacks, by kind of attacker (ATT_* bits)
  var wAttacks = new Int8Array(128), bAttacks = new Int8Array(128);
  var ATT_PAWN = 1, ATT_KNIGHT = 2, ATT_ROOK = 4, ATT_QUEEN = 8, ATT_KING = 16, ATT_BISHOP = 32;
  var ATT_MINOR = ATT_KNIGHT | ATT_BISHOP;
  var evalPieces = new Int16Array(32), evalPassed = new Int16Array(16);
  // every occupied square, in board order (filled by pass 1)
  var evalOccupied = new Int16Array(32);
  // squares next to (or on) each king: nearKing[sq] bit 1 = white king, 2 = black king
  var nearKing = new Int8Array(128);
  function markKingZone(ksq, bit) {
    for (var i = 0; i < 8; i++) { var t = ksq + KING_OFF[i]; if (onBoard(t)) nearKing[t] |= bit; }
    nearKing[ksq] |= bit;
  }
  function clearKingZone(ksq) {
    for (var i = 0; i < 8; i++) { var t = ksq + KING_OFF[i]; if (onBoard(t)) nearKing[t] = 0; }
    nearKing[ksq] = 0;
  }
  var checkMg = 0, checkEg = 0;

  // Safe checks against the king on ksq, added to checkMg/checkEg with sign.
  function addSafeChecks(bd, ksq, enemyColor, enemyAtt, ownAtt, sign) {
    var i, d, t, p;
    for (i = 0; i < 8; i++) {
      t = ksq + KNIGHT_OFF[i];
      if (!onBoard(t) || !(enemyAtt[t] & ATT_KNIGHT) || ownAtt[t]) continue;
      p = bd[t];
      if (p && (p & BLACK) === enemyColor) continue;
      checkMg += sign * SAFE_CHECK_MG[N]; checkEg += sign * SAFE_CHECK_EG[N];
    }
    for (i = 0; i < 8; i++) {
      d = KING_OFF[i];
      // KING_OFF[0, 2, 5, 7] are the diagonals
      var slider = (i === 0 || i === 2 || i === 5 || i === 7) ? ATT_BISHOP : ATT_ROOK, type = slider === ATT_BISHOP ? B : R;
      for (t = ksq + d; onBoard(t); t += d) {
        p = bd[t];
        if (p && (p & BLACK) === enemyColor) break;
        if (!ownAtt[t]) {
          if (enemyAtt[t] & slider) { checkMg += sign * SAFE_CHECK_MG[type]; checkEg += sign * SAFE_CHECK_EG[type]; }
          if (enemyAtt[t] & ATT_QUEEN) { checkMg += sign * SAFE_CHECK_MG[Q]; checkEg += sign * SAFE_CHECK_EG[Q]; }
        }
        if (p) break;
      }
    }
  }

  var wPawnFiles = new Int8Array(8), bPawnFiles = new Int8Array(8);
  var wPawnRankMax = new Int8Array(8), bPawnRankMin = new Int8Array(8);

  function evaluateClassical(pos) {
    var bd = pos.board;
    var mg = 0, eg = 0, phase = 0;
    wPawnFiles.fill(0); bPawnFiles.fill(0); wPawnRankMax.fill(-1); bPawnRankMin.fill(8);
    var wBishops = 0, bBishops = 0;
    var wNonPawn = 0, bNonPawn = 0;
    var wPawnsLight = 0, bPawnsLight = 0, wPawnCount = 0, bPawnCount = 0;
    var sq, pc, type, r, f, i, d, t, tp;

    wPawnAtt.fill(0);
    bPawnAtt.fill(0);
    wAttacks.fill(0);
    bAttacks.fill(0);
    var nPieces = 0, nPassed = 0, nOcc = 0;

    /* pass 1: pawn skeleton, material counts */
    for (sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      pc = bd[sq];
      if (!pc) continue;
      evalOccupied[nOcc++] = sq;
      type = pc & 7;
      r = rankOf(sq); f = fileOf(sq);
      if (type === P) {
        if (pc & BLACK) {
          bPawnFiles[f]++; bPawnCount++; bPawnsLight += (r + f) & 1;
          if (r < bPawnRankMin[f]) bPawnRankMin[f] = r;
          t = sq - 15; if (onBoard(t)) { bPawnAtt[t] = 1; bAttacks[t] = ATT_PAWN; }
          t = sq - 17; if (onBoard(t)) { bPawnAtt[t] = 1; bAttacks[t] = ATT_PAWN; }
        } else {
          wPawnFiles[f]++; wPawnCount++; wPawnsLight += (r + f) & 1;
          if (r > wPawnRankMax[f]) wPawnRankMax[f] = r;
          t = sq + 15; if (onBoard(t)) { wPawnAtt[t] = 1; wAttacks[t] = ATT_PAWN; }
          t = sq + 17; if (onBoard(t)) { wPawnAtt[t] = 1; wAttacks[t] = ATT_PAWN; }
        }
      } else if (type !== K) {
        if (type === B) { if (pc & BLACK) bBishops++; else wBishops++; }
        if (pc & BLACK) bNonPawn += VAL[type]; else wNonPawn += VAL[type];
      }
      phase += PHASE_W[type];
    }

    var wKing = pos.kings[0], bKing = pos.kings[1];
    var wAttackUnits = 0, bAttackUnits = 0;
    markKingZone(wKing, 1); markKingZone(bKing, 2);

    /* pass 2: per-piece evaluation */
    for (var oi = 0; oi < nOcc; oi++) {
      sq = evalOccupied[oi];
      pc = bd[sq];
      type = pc & 7;
      r = rankOf(sq); f = fileOf(sq);
      var black = (pc & BLACK) !== 0;
      var idx = black ? ((7 - r) * 8 + f) : (r * 8 + f);
      var vmg = MAT_MG[type] + PST_MG[type][idx];
      var veg = MAT_EG[type] + PST_EG[type][idx];
      var oppKing = black ? wKing : bKing, oppZone = black ? 1 : 2;
      var oppPawnAtt = black ? wPawnAtt : bPawnAtt;
      var ownPawnAtt = black ? bPawnAtt : wPawnAtt;
      var ownAttacks = black ? bAttacks : wAttacks;
      var attUnits = 0;
      if (type !== K) evalPieces[nPieces++] = sq;

      if (type !== P && type !== K && oppPawnAtt[sq]) { vmg += THREAT_PAWN_MG[type]; veg += THREAT_PAWN_EG[type]; }
      if (type === P) {
        var own = black ? bPawnFiles : wPawnFiles;
        if (own[f] > 1) { vmg += DOUBLED_MG; veg += DOUBLED_EG; }
        var isolated = (f === 0 || !own[f - 1]) && (f === 7 || !own[f + 1]);
        if (isolated) { vmg += ISOLATED_MG; veg += ISOLATED_EG; }
        var passed = true;
        for (var df = -1; df <= 1; df++) {
          var nf = f + df;
          if (nf < 0 || nf > 7) continue;
          if (black) { if (wPawnFiles[nf] && wPawnRankMax[nf] < r) passed = false; }
          else { if (bPawnFiles[nf] && bPawnRankMin[nf] > r) passed = false; }
        }
        if (passed) {
          var adv = black ? (7 - r) : r;
          vmg += PASSED_MG[adv];
          veg += PASSED_EG[adv];
          if (bd[sq + (black ? -16 : 16)]) { vmg += PASSED_BLOCKED_MG; veg += PASSED_BLOCKED_EG; }
          else evalPassed[nPassed++] = sq;
          // passed pawn is worth more when the enemy king is far from it
          veg += (sqDist(oppKing, sq) - sqDist(black ? bKing : wKing, sq)) * adv * PASSED_KING;
        }
        // pawn defended by another pawn
        if (ownPawnAtt[sq]) { vmg += PROTECTED_MG; veg += PROTECTED_EG; }
        // side by side with another pawn
        if ((f > 0 && bd[sq - 1] === pc) || (f < 7 && bd[sq + 1] === pc)) { vmg += PHALANX_MG; veg += PHALANX_EG; }
      } else if (type === N || type === B) {
        var offs = type === N ? KNIGHT_OFF : BISHOP_OFF;
        var mob = 0;
        if (type === N) {
          for (i = 0; i < 8; i++) {
            t = sq + offs[i];
            if (!onBoard(t)) continue;
            ownAttacks[t] |= ATT_KNIGHT;
            tp = bd[t];
            if (tp && ((tp & BLACK) !== 0) === black) continue;
            if (oppPawnAtt[t]) continue;
            mob++;
            if (nearKing[t] & oppZone) attUnits += ATT_WEIGHT[N];
          }
          if (mob > 8) mob = 8;
          vmg += MOB_N_MG[mob]; veg += MOB_N_EG[mob];
        } else {
          for (i = 0; i < 4; i++) {
            d = offs[i]; t = sq + d;
            while (onBoard(t)) {
              ownAttacks[t] |= ATT_BISHOP;
              tp = bd[t];
              if (tp && ((tp & BLACK) !== 0) === black) break;
              if (!oppPawnAtt[t]) mob++;
              if (nearKing[t] & oppZone) attUnits += ATT_WEIGHT[B];
              if (tp) break;
              t += d;
            }
          }
          if (mob > 13) mob = 13;
          vmg += MOB_B_MG[mob]; veg += MOB_B_EG[mob];
          var samePawns = ((r + f) & 1) ? (black ? bPawnsLight : wPawnsLight) : (black ? bPawnCount - bPawnsLight : wPawnCount - wPawnsLight);
          vmg += BISHOP_PAWNS_MG * samePawns; veg += BISHOP_PAWNS_EG * samePawns;
        }
        if ((black ? r > 0 : r < 7) && bd[sq + (black ? -16 : 16)] === (P | (black ? BLACK : 0))) { vmg += MINOR_BEHIND_PAWN_MG; veg += MINOR_BEHIND_PAWN_EG; }
        // outpost: protected by own pawn, cannot be hit by an enemy pawn
        if (ownPawnAtt[sq] && !oppPawnAtt[sq]) {
          var advRank = black ? (7 - r) : r;
          if (advRank >= 3 && advRank <= 5) {
            var canBeHit = false;
            for (var of2 = -1; of2 <= 1; of2 += 2) {
              var nf2 = f + of2;
              if (nf2 < 0 || nf2 > 7) continue;
              if (black) { if (wPawnFiles[nf2] && wPawnRankMax[nf2] < r) canBeHit = true; }
              else { if (bPawnFiles[nf2] && bPawnRankMin[nf2] > r) canBeHit = true; }
            }
            if (!canBeHit) { vmg += type === N ? OUTPOST_N_MG : OUTPOST_B_MG; veg += type === N ? OUTPOST_N_EG : OUTPOST_B_EG; }
          }
        }
      } else if (type === R) {
        var mobR = 0;
        for (i = 0; i < 4; i++) {
          d = ROOK_OFF[i]; t = sq + d;
          while (onBoard(t)) {
            ownAttacks[t] |= ATT_ROOK;
            tp = bd[t];
            if (tp && ((tp & BLACK) !== 0) === black) break;
            if (!oppPawnAtt[t]) mobR++;
            if (nearKing[t] & oppZone) attUnits += ATT_WEIGHT[R];
            if (tp) break;
            t += d;
          }
        }
        if (mobR > 14) mobR = 14;
        vmg += MOB_R_MG[mobR]; veg += MOB_R_EG[mobR];
        var ownP = black ? bPawnFiles : wPawnFiles;
        var oppP = black ? wPawnFiles : bPawnFiles;
        if (!ownP[f]) { vmg += oppP[f] ? ROOK_SEMI_MG : ROOK_OPEN_MG; veg += oppP[f] ? ROOK_SEMI_EG : ROOK_OPEN_EG; }
        // rook on the 7th (relative)
        var relRank = black ? (7 - r) : r;
        if (relRank === 6) { vmg += ROOK_7TH_MG; veg += ROOK_7TH_EG; }
      } else if (type === Q) {
        var mobQ = 0;
        for (i = 0; i < 8; i++) {
          d = KING_OFF[i]; t = sq + d;
          while (onBoard(t)) {
            ownAttacks[t] |= ATT_QUEEN;
            tp = bd[t];
            if (tp && ((tp & BLACK) !== 0) === black) break;
            if (!oppPawnAtt[t]) mobQ++;
            if (nearKing[t] & oppZone) attUnits += ATT_WEIGHT[Q];
            if (tp) break;
            t += d;
          }
        }
        if (mobQ > 27) mobQ = 27;
        vmg += MOB_Q_MG[mobQ]; veg += MOB_Q_EG[mobQ];
      } else if (type === K) {
        for (i = 0; i < 8; i++) { t = sq + KING_OFF[i]; if (onBoard(t)) ownAttacks[t] |= ATT_KING; }
        var shield = 0;
        var fwd = black ? -16 : 16;
        var ownPawn = P | (black ? BLACK : 0);
        for (var sf = -1; sf <= 1; sf++) {
          var s1 = sq + fwd + sf;
          if (onBoard(s1) && bd[s1] === ownPawn) shield += SHIELD_NEAR;
          var s2 = sq + fwd * 2 + sf;
          if (onBoard(s2) && bd[s2] === ownPawn) shield += SHIELD_FAR;
        }
        // open files next to the king are dangerous
        var oppMat = black ? wNonPawn : bNonPawn;
        var ownPF = black ? bPawnFiles : wPawnFiles;
        for (var kf = f - 1; kf <= f + 1; kf++) {
          if (kf < 0 || kf > 7) continue;
          if (!ownPF[kf]) shield += SHIELD_OPEN;
        }
        vmg += Math.round(shield * Math.min(1, oppMat / 1400));
      }

      if (black) { mg -= vmg; eg -= veg; bAttackUnits += attUnits; }
      else { mg += vmg; eg += veg; wAttackUnits += attUnits; }
    }

    clearKingZone(wKing); clearKingZone(bKing);

    /* pass 3: threats, now that every attack is known */
    for (i = 0; i < nPieces; i++) {
      sq = evalPieces[i];
      pc = bd[sq]; type = pc & 7;
      var blackPc = (pc & BLACK) !== 0;
      var enemy = blackPc ? wAttacks[sq] : bAttacks[sq];
      if (!enemy) continue;
      var tmg = 0, teg = 0;
      if (!(blackPc ? bAttacks[sq] : wAttacks[sq])) { tmg += HANGING_MG[type]; teg += HANGING_EG[type]; }
      if (enemy & ATT_MINOR) { tmg += THREAT_MINOR_MG[type]; teg += THREAT_MINOR_EG[type]; }
      if (enemy & ATT_ROOK) { tmg += THREAT_ROOK_MG[type]; teg += THREAT_ROOK_EG[type]; }
      if (blackPc) { mg -= tmg; eg -= teg; } else { mg += tmg; eg += teg; }
    }
    for (i = 0; i < nPassed; i++) {
      sq = evalPassed[i];
      var blackP = (bd[sq] & BLACK) !== 0;
      if (blackP ? wAttacks[sq - 16] : bAttacks[sq + 16]) continue;
      var advP = blackP ? 7 - rankOf(sq) : rankOf(sq);
      if (blackP) { mg -= PASSED_FREE_MG[advP]; eg -= PASSED_FREE_EG[advP]; }
      else { mg += PASSED_FREE_MG[advP]; eg += PASSED_FREE_EG[advP]; }
    }
    checkMg = 0; checkEg = 0;
    addSafeChecks(bd, wKing, BLACK, bAttacks, wAttacks, -1);
    addSafeChecks(bd, bKing, WHITE, wAttacks, bAttacks, 1);
    mg += checkMg; eg += checkEg;

    if (wBishops >= 2) { mg += BISHOP_PAIR_MG; eg += BISHOP_PAIR_EG; }
    if (bBishops >= 2) { mg -= BISHOP_PAIR_MG; eg -= BISHOP_PAIR_EG; }

    // king danger only matters while the attacker still has material
    if (bNonPawn >= 900) {
      var wu = Math.min(79, bAttackUnits);
      mg -= KING_DANGER[wu];
    }
    if (wNonPawn >= 900) {
      var bu = Math.min(79, wAttackUnits);
      mg += KING_DANGER[bu];
    }

    if (phase > TOTAL_PHASE) phase = TOTAL_PHASE;
    var score = ((mg * phase) + (eg * (TOTAL_PHASE - phase))) / TOTAL_PHASE;

    /* lone-king mate driving: push the bare king to the edge, bring ours close */
    if (score > 400 && bPawnCount === 0 && bNonPawn <= 330) {
      score += 12 * (3 - centerDist(bKing)) + 8 * (7 - sqDist(wKing, bKing));
    } else if (score < -400 && wPawnCount === 0 && wNonPawn <= 330) {
      score -= 12 * (3 - centerDist(wKing)) + 8 * (7 - sqDist(wKing, bKing));
    }

    /* drawish scaling: no pawns and near-equal material rarely wins */
    if (wPawnCount === 0 && bPawnCount === 0 && Math.abs(wNonPawn - bNonPawn) < 400) score = score / 4;

    // Whole centipawns, so a score cached in the hash table equals a fresh one.
    score = (score < 0 ? -Math.round(-score) : Math.round(score)) + (pos.side === WHITE ? TEMPO : -TEMPO);
    return pos.side === WHITE ? score : -score;
  }

  /* ===================== Trainable residual evaluation =====================
     A shared sparse piece-square network sees the board from each colour's
     perspective. Subtracting those outputs enforces colour/rank symmetry;
     the classical evaluator remains the baseline, including its tempo term.
     Models are opt-in. New models have zero output weights and therefore
     reproduce the classical evaluation exactly until they are trained. */
  var NETWORK_FORMAT = 'arbiter-residual-network';
  var NETWORK_INPUTS = 768;
  var NETWORK_SCALE = 400;
  var NETWORK_LIMIT = 2000;
  var activeNetwork = null;
  var networkWhite = null, networkBlack = null;
  // Bumped whenever weights change, invalidating every cached accumulator.
  var networkVersion = 0;

  function networkInteger(value, low, high, name) {
    if (!Number.isSafeInteger(value) || value < low || value > high)
      throw new Error('Invalid network ' + name);
    return value;
  }

  function networkRandom(seed) {
    var state = seed >>> 0;
    if (!state) state = 0x9e3779b9;
    return function () {
      state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
      return (state >>> 0) / 4294967296;
    };
  }

  function copyNetworkMetadata(meta) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta))
      throw new Error('Invalid network metadata');
    return {
      seed: networkInteger(meta.seed, 0, 4294967295, 'seed'),
      trainingSteps: networkInteger(meta.trainingSteps, 0, Number.MAX_SAFE_INTEGER, 'trainingSteps'),
      trainingSamples: networkInteger(meta.trainingSamples, 0, Number.MAX_SAFE_INTEGER, 'trainingSamples'),
      epochs: networkInteger(meta.epochs, 0, Number.MAX_SAFE_INTEGER, 'epochs')
    };
  }

  function networkWeights(values, size, name) {
    if ((!Array.isArray(values) && !ArrayBuffer.isView(values)) || values.length !== size)
      throw new Error('Invalid network ' + name + ' shape');
    var result = new Float64Array(size);
    for (var i = 0; i < size; i++) {
      var value = values[i];
      if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 16)
        throw new Error('Invalid network ' + name + ' weight at ' + i);
      result[i] = value;
    }
    return result;
  }

  function validateNetwork(model) {
    if (model && typeof model === 'object' && model.format === NNUE_FORMAT) return validateNnue(model);
    if (!model || typeof model !== 'object' || Array.isArray(model) ||
        model.format !== NETWORK_FORMAT || model.version !== 1 ||
        model.inputs !== NETWORK_INPUTS || model.activation !== 'clipped-relu' ||
        model.outputScale !== NETWORK_SCALE || model.maxResidual !== NETWORK_LIMIT)
      throw new Error('Unsupported or invalid Arbiter network format');
    var hidden = networkInteger(model.hidden, 1, 256, 'hidden size');
    return {
      format: NETWORK_FORMAT, version: 1, inputs: NETWORK_INPUTS, hidden: hidden,
      activation: 'clipped-relu', outputScale: NETWORK_SCALE, maxResidual: NETWORK_LIMIT,
      inputWeights: networkWeights(model.inputWeights, NETWORK_INPUTS * hidden, 'inputWeights'),
      hiddenBias: networkWeights(model.hiddenBias, hidden, 'hiddenBias'),
      outputWeights: networkWeights(model.outputWeights, hidden, 'outputWeights'),
      metadata: copyNetworkMetadata(model.metadata)
    };
  }

  function serializeNetwork(model) {
    if (model.nnue) return makeNnue(model);
    return {
      format: model.format, version: model.version, inputs: model.inputs, hidden: model.hidden,
      activation: model.activation, outputScale: model.outputScale, maxResidual: model.maxResidual,
      inputWeights: Array.from(model.inputWeights), hiddenBias: Array.from(model.hiddenBias),
      outputWeights: Array.from(model.outputWeights), metadata: copyNetworkMetadata(model.metadata)
    };
  }

  function createNetwork(opts) {
    opts = opts || {};
    var hidden = networkInteger(opts.hidden === undefined ? 32 : opts.hidden, 1, 256, 'hidden size');
    var seed = networkInteger(opts.seed === undefined ? 1 : opts.seed, 0, 4294967295, 'seed');
    var random = networkRandom(seed);
    var input = new Float64Array(NETWORK_INPUTS * hidden);
    var bias = new Float64Array(hidden);
    for (var i = 0; i < input.length; i++) input[i] = (random() - 0.5) * 0.2;
    bias.fill(0.1);
    return serializeNetwork({
      format: NETWORK_FORMAT, version: 1, inputs: NETWORK_INPUTS, hidden: hidden,
      activation: 'clipped-relu', outputScale: NETWORK_SCALE, maxResidual: NETWORK_LIMIT,
      inputWeights: input, hiddenBias: bias, outputWeights: new Float64Array(hidden),
      metadata: { seed: seed, trainingSteps: 0, trainingSamples: 0, epochs: 0 }
    });
  }

  function loadNetwork(model) {
    // Complete validation before replacing the active model or clearing search state.
    var candidate = model === null ? null : validateNetwork(model);
    activeNetwork = candidate;
    networkWhite = candidate ? new Float64Array(candidate.hidden) : null;
    networkBlack = candidate ? new Float64Array(candidate.hidden) : null;
    networkVersion++;
    clearTT();
    return networkInfo();
  }

  function exportNetwork() { return activeNetwork ? serializeNetwork(activeNetwork) : null; }

  function networkInfo() {
    if (!activeNetwork) return { loaded: false };
    if (activeNetwork.nnue) return {
      loaded: true, format: NNUE_FORMAT, version: 1, inputs: NETWORK_INPUTS, hidden: activeNetwork.hidden, buckets: activeNetwork.buckets,
      residual: activeNetwork.residual,
      parameters: NETWORK_INPUTS * activeNetwork.hidden + activeNetwork.hidden + activeNetwork.buckets * (2 * activeNetwork.hidden + 1),
      metadata: nnueMetadata(activeNetwork.metadata)
    };
    return {
      loaded: true, format: activeNetwork.format, version: activeNetwork.version,
      inputs: NETWORK_INPUTS, hidden: activeNetwork.hidden,
      parameters: NETWORK_INPUTS * activeNetwork.hidden + activeNetwork.hidden * 2,
      metadata: copyNetworkMetadata(activeNetwork.metadata)
    };
  }

  function featureIndex(piece, square, perspective) {
    var relativeSquare = ((perspective === BLACK ? 7 - (square >> 4) : square >> 4) * 8) + (square & 7);
    return ((piece & BLACK) === perspective ? 0 : 384) + ((piece & 7) - 1) * 64 + relativeSquare;
  }

  function clippedRelu(value) { return value <= 0 ? 0 : value >= 1 ? 1 : value; }

  function networkForward(pos, model, white, black) {
    var h = model.hidden, i, sq, piece, w, b;
    white.set(model.hiddenBias); black.set(model.hiddenBias);
    for (sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      piece = pos.board[sq];
      if (!piece) continue;
      w = featureIndex(piece, sq, WHITE) * h;
      b = featureIndex(piece, sq, BLACK) * h;
      for (i = 0; i < h; i++) {
        white[i] += model.inputWeights[w + i];
        black[i] += model.inputWeights[b + i];
      }
    }
    var raw = 0;
    for (i = 0; i < h; i++) {
      white[i] = clippedRelu(white[i]); black[i] = clippedRelu(black[i]);
      raw += model.outputWeights[i] * (white[i] - black[i]);
    }
    return raw;
  }

  /* Incremental accumulators. Hidden pre-activations for both perspectives are
     kept per ply. A move changes at most four piece-square features, so a child
     accumulator is its parent's plus a few weight rows instead of a full pass.
     makeMove invalidates the slot it enters; null moves keep the board and slot. */
  function accumulatorAdd(acc, weights, offset, h, sign) {
    for (var i = 0; i < h; i++) acc[i] += sign * weights[offset + i];
  }
  function accumulatorFeature(w, b, model, piece, square, sign) {
    var h = model.hidden;
    accumulatorAdd(w, model.inputWeights, featureIndex(piece, square, WHITE) * h, h, sign);
    accumulatorAdd(b, model.inputWeights, featureIndex(piece, square, BLACK) * h, h, sign);
  }
  function accumulatorSlot(pos, index, h) {
    if (!pos.accW[index] || pos.accW[index].length !== h) {
      pos.accW[index] = new Float64Array(h); pos.accB[index] = new Float64Array(h);
    }
  }
  function accumulatorRefresh(pos, index, model) {
    accumulatorSlot(pos, index, model.hidden);
    var w = pos.accW[index], b = pos.accB[index];
    w.set(model.hiddenBias); b.set(model.hiddenBias);
    for (var sq = 0; sq < 128; sq++) {
      if ((sq & 0x88) || !pos.board[sq]) continue;
      accumulatorFeature(w, b, model, pos.board[sq], sq, 1);
    }
    pos.accVer[index] = networkVersion;
  }
  function accumulatorChild(pos, index, model) {
    accumulatorSlot(pos, index, model.hidden);
    var w = pos.accW[index], b = pos.accB[index], rec = pos.history[index - 1];
    w.set(pos.accW[index - 1]); b.set(pos.accB[index - 1]);
    var m = rec.move, pc = rec.piece, us = pc & BLACK, from = mFrom(m), to = mTo(m);
    accumulatorFeature(w, b, model, pc, from, -1);
    accumulatorFeature(w, b, model, mPromo(m) ? (mPromo(m) | us) : pc, to, 1);
    if (mEp(m)) accumulatorFeature(w, b, model, P | (us ^ BLACK), to + (us === WHITE ? -16 : 16), -1);
    else if (mCap(m)) accumulatorFeature(w, b, model, mCap(m), to, -1);
    if (mCastle(m)) {
      var rook = R | us;
      if (to === 0x06 || to === 0x76) { accumulatorFeature(w, b, model, rook, to + 1, -1); accumulatorFeature(w, b, model, rook, to - 1, 1); }
      else { accumulatorFeature(w, b, model, rook, to - 2, -1); accumulatorFeature(w, b, model, rook, to + 1, 1); }
    }
    pos.accVer[index] = networkVersion;
  }
  function accumulatorFor(pos, model) {
    var index = pos.history.length, j = index;
    if (pos.accVer[index] === networkVersion) return index;
    // Walk back to a valid ancestor; beyond a few plies a refresh is cheaper.
    while (j > 0 && index - j < 6 && pos.accVer[j] !== networkVersion) j--;
    if (pos.accVer[j] !== networkVersion) { accumulatorRefresh(pos, index, model); return index; }
    for (var k = j + 1; k <= index; k++) accumulatorChild(pos, k, model);
    return index;
  }

  /* ===================== NNUE evaluation =====================
     The main neural evaluation (format 'arbiter-nnue'), trained by
     tools/nnue/train.c on positions from Arbiter's own games:
       768 piece-square inputs seen from each side (own pieces first, the
       board flipped for Black) -> `hidden` units shared by both sides
       (SCReLU: clamp(x, 0, 1)^2) -> one of `buckets` linear outputs, chosen
       by the number of pieces on the board, over [side to move, other side].
     The output times 400 is the score in centipawns for the side to move.
     It reuses the incremental accumulators above. Weights are stored as
     base64 little-endian int16 with a scale per tensor. */
  var NNUE_FORMAT = 'arbiter-nnue';
  var NNUE_SCALE = 400;
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function base64Bytes(text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4) throw new Error('Invalid network data');
    var pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
    var bytes = new Uint8Array(text.length / 4 * 3 - pad), j = 0;
    for (var i = 0; i < text.length; i += 4) {
      var n = (B64.indexOf(text[i]) << 18) | (B64.indexOf(text[i + 1]) << 12) | ((B64.indexOf(text[i + 2]) & 63) << 6) | (B64.indexOf(text[i + 3]) & 63);
      if (j < bytes.length) bytes[j++] = n >> 16 & 255;
      if (j < bytes.length) bytes[j++] = n >> 8 & 255;
      if (j < bytes.length) bytes[j++] = n & 255;
    }
    return bytes;
  }
  function bytesBase64(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i += 3) {
      var n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
      out += B64[n >> 18 & 63] + B64[n >> 12 & 63] + (i + 1 < bytes.length ? B64[n >> 6 & 63] : '=') + (i + 2 < bytes.length ? B64[n & 63] : '=');
    }
    return out;
  }
  function decodeTensor(t, size, name) {
    if (!t || typeof t !== 'object' || typeof t.scale !== 'number' || !(t.scale > 0) || !isFinite(t.scale)) throw new Error('Invalid network ' + name);
    var bytes = base64Bytes(t.data);
    if (bytes.length !== size * 2) throw new Error('Invalid network ' + name + ' shape');
    var out = new Float32Array(size), inv = 1 / t.scale;
    for (var i = 0; i < size; i++) {
      var v = bytes[2 * i] | (bytes[2 * i + 1] << 8);
      out[i] = (v >= 32768 ? v - 65536 : v) * inv;
    }
    return out;
  }
  function encodeTensor(values) {
    var most = 0;
    for (var i = 0; i < values.length; i++) if (Math.abs(values[i]) > most) most = Math.abs(values[i]);
    var scale = most > 0 ? 32767 / most : 1, bytes = new Uint8Array(values.length * 2);
    for (var j = 0; j < values.length; j++) {
      var q = Math.max(-32767, Math.min(32767, Math.round(values[j] * scale))) & 65535;
      bytes[2 * j] = q & 255; bytes[2 * j + 1] = q >> 8;
    }
    return { scale: scale, data: bytesBase64(bytes) };
  }
  function nnueMetadata(meta) {
    var out = {};
    if (meta && typeof meta === 'object' && !Array.isArray(meta))
      Object.keys(meta).forEach(function (k) { var v = meta[k]; if (typeof v === 'number' && isFinite(v) || typeof v === 'string' && v.length <= 200) out[k] = v; });
    return out;
  }
  function validateNnue(model) {
    if (model.version !== 1 || model.inputs !== NETWORK_INPUTS || model.activation !== 'screlu' || model.outputScale !== NNUE_SCALE)
      throw new Error('Unsupported or invalid Arbiter network format');
    var hidden = networkInteger(model.hidden, 1, 1024, 'hidden size'), buckets = networkInteger(model.buckets, 1, 16, 'bucket count');
    if (model.residual !== undefined && typeof model.residual !== 'boolean') throw new Error('Invalid network residual flag');
    if (!Array.isArray(model.outputBias) || model.outputBias.length !== buckets || !model.outputBias.every(function (v) { return typeof v === 'number' && isFinite(v) && Math.abs(v) < 64; }))
      throw new Error('Invalid network outputBias');
    return {
      nnue: true, format: NNUE_FORMAT, version: 1, inputs: NETWORK_INPUTS, hidden: hidden, buckets: buckets,
      activation: 'screlu', outputScale: NNUE_SCALE, residual: model.residual === true,
      inputWeights: decodeTensor(model.inputWeights, NETWORK_INPUTS * hidden, 'inputWeights'),
      hiddenBias: decodeTensor(model.hiddenBias, hidden, 'hiddenBias'),
      outputWeights: decodeTensor(model.outputWeights, buckets * 2 * hidden, 'outputWeights'),
      outputBias: Float32Array.from(model.outputBias),
      metadata: nnueMetadata(model.metadata)
    };
  }
  // Build a model from plain float arrays (trainers use this).
  // With residual: true the network learns a correction that is added to the
  // classical evaluation, instead of the whole evaluation.
  function makeNnue(parts) {
    var model = {
      format: NNUE_FORMAT, version: 1, inputs: NETWORK_INPUTS, hidden: parts.hidden, buckets: parts.buckets,
      activation: 'screlu', outputScale: NNUE_SCALE,
      inputWeights: encodeTensor(parts.inputWeights), hiddenBias: encodeTensor(parts.hiddenBias),
      outputWeights: encodeTensor(parts.outputWeights), outputBias: Array.from(parts.outputBias, function (v) { return Math.round(v * 1e6) / 1e6; }),
      metadata: nnueMetadata(parts.metadata)
    };
    if (parts.residual) model.residual = true;
    return model;
  }
  function nnueBucket(pieces, buckets) {
    var b = ((pieces - 2) * buckets / 31) | 0;
    return b < 0 ? 0 : b >= buckets ? buckets - 1 : b;
  }
  function evaluateNnue(pos, model) {
    var index = accumulatorFor(pos, model), us, them;
    if (pos.side === WHITE) { us = pos.accW[index]; them = pos.accB[index]; }
    else { us = pos.accB[index]; them = pos.accW[index]; }
    var h = model.hidden, o = model.outputWeights, bk = nnueBucket(pos.pieces, model.buckets);
    var base = bk * 2 * h, out = model.outputBias[bk], x;
    for (var i = 0; i < h; i++) {
      x = us[i];
      if (x > 0) { if (x > 1) x = 1; out += o[base + i] * x * x; }
      x = them[i];
      if (x > 0) { if (x > 1) x = 1; out += o[base + h + i] * x * x; }
    }
    var score = Math.round(out * NNUE_SCALE);
    if (model.residual) score += evaluateClassical(pos);
    return score > 20000 ? 20000 : score < -20000 ? -20000 : score;
  }

  // Classical evaluations by position: it depends on nothing the two hashes
  // do not cover, and the weights never change, so entries never go stale.
  var EC_SIZE = 1 << 16;
  var ecHash = new Int32Array(EC_SIZE), ecHash2 = new Int32Array(EC_SIZE), ecValue = new Int32Array(EC_SIZE);
  function classicalCached(pos) {
    var i = pos.hash & (EC_SIZE - 1), h2 = pos.hash2 | 1;
    if (ecHash2[i] === h2 && ecHash[i] === (pos.hash | 0)) return ecValue[i];
    var v = evaluateClassical(pos);
    ecHash[i] = pos.hash | 0; ecHash2[i] = h2; ecValue[i] = v;
    return v;
  }

  function evaluate(pos) {
    var model = activeNetwork;
    if (model && model.nnue) return evaluateNnue(pos, model);
    var baseline = classicalCached(pos);
    if (!model) return baseline;
    var index = accumulatorFor(pos, model), w = pos.accW[index], b = pos.accB[index];
    var raw = 0, out = model.outputWeights;
    for (var i = 0; i < model.hidden; i++) raw += out[i] * (clippedRelu(w[i]) - clippedRelu(b[i]));
    var residual = NETWORK_LIMIT * Math.tanh(raw * NETWORK_SCALE / NETWORK_LIMIT);
    return baseline + (pos.side === WHITE ? residual : -residual);
  }

  function trainingPosition(fen) {
    if (typeof fen !== 'string') throw new Error('Training sample requires a FEN string');
    var fields = fen.trim().split(/\s+/), rows = fields[0].split('/');
    if (fields.length < 4 || fields.length > 6 || rows.length !== 8 ||
        !/^[wb]$/.test(fields[1]) || !/^(?:-|K?Q?k?q?)$/.test(fields[2]) ||
        !/^(?:-|[a-h][36])$/.test(fields[3]) ||
        (fields[4] !== undefined && (!/^\d+$/.test(fields[4]) || !Number.isSafeInteger(+fields[4]))) ||
        (fields[5] !== undefined && (!/^[1-9]\d*$/.test(fields[5]) || !Number.isSafeInteger(+fields[5]))))
      throw new Error('Invalid training FEN');
    var whiteKings = 0, blackKings = 0, pieces = 0;
    for (var r = 0; r < 8; r++) {
      var files = 0;
      for (var f = 0; f < rows[r].length; f++) {
        var ch = rows[r][f];
        if (/^[1-8]$/.test(ch)) files += +ch;
        else if (/^[pnbrqkPNBRQK]$/.test(ch)) {
          files++; pieces++;
          if (ch === 'K') whiteKings++;
          if (ch === 'k') blackKings++;
        } else throw new Error('Invalid training FEN piece');
      }
      if (files !== 8) throw new Error('Invalid training FEN rank');
    }
    if (whiteKings !== 1 || blackKings !== 1 || pieces > 32) throw new Error('Invalid training FEN kings or piece count');
    return new Position(fen);
  }

  function networkProbability(score) {
    // Stable sigmoid, with scores expressed in the same centipawns as search.
    var x = score / NETWORK_SCALE;
    return x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
  }

  /* Mini-batch training of the residual network on side-to-move probabilities.
     Default optimizer: Adam (lazy updates on the sparse input rows a batch touches);
     'sgd' remains available. Loss is mean squared probability error. */
  function trainNetwork(samples, opts) {
    if (!activeNetwork) throw new Error('Load or create and load a network before training');
    opts = opts || {};
    var optimizer = opts.optimizer === undefined ? 'adam' : opts.optimizer;
    if (optimizer !== 'adam' && optimizer !== 'sgd') throw new Error('Invalid network optimizer (use adam or sgd)');
    var epochs = networkInteger(opts.epochs === undefined ? 1 : opts.epochs, 1, 10000, 'training epochs');
    var rate = opts.learningRate === undefined ? (optimizer === 'adam' ? 0.001 : 0.01) : opts.learningRate;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || rate > 1)
      throw new Error('Invalid network learningRate (must be greater than 0 and at most 1)');
    var batchSize = networkInteger(opts.batchSize === undefined ? 32 : opts.batchSize, 1, 65536, 'batchSize');
    // Decoupled weight decay pulls weights toward zero, i.e. toward the classical evaluation.
    var decay = opts.weightDecay === undefined ? 0 : opts.weightDecay;
    if (typeof decay !== 'number' || !Number.isFinite(decay) || decay < 0 || decay >= 1)
      throw new Error('Invalid network weightDecay (must be at least 0 and below 1)');
    var seed = networkInteger(opts.seed === undefined ? 1 : opts.seed, 0, 4294967295, 'training seed');
    if (!Array.isArray(samples) || !samples.length) throw new Error('Training requires at least one sample');
    var model = activeNetwork, h = model.hidden, prepared = [], order = [];
    var i, j, k, e;
    // Validate the entire dataset first: a bad later sample must not partially train.
    for (i = 0; i < samples.length; i++) {
      var sample = samples[i];
      if (!sample || typeof sample.target !== 'number' || !Number.isFinite(sample.target) || sample.target < 0 || sample.target > 1)
        throw new Error('Training target must be a side-to-move probability between 0 and 1');
      var position = trainingPosition(sample.fen), wf = [], bf = [];
      for (j = 0; j < 128; j++) {
        if ((j & 0x88) || !position.board[j]) continue;
        wf.push(featureIndex(position.board[j], j, WHITE) * h);
        bf.push(featureIndex(position.board[j], j, BLACK) * h);
      }
      prepared.push({ position: position, baseline: evaluateClassical(position), target: sample.target,
        sign: position.side === WHITE ? 1 : -1, whiteFeatures: wf, blackFeatures: bf });
      order.push(i);
    }
    var meta = model.metadata;
    networkInteger(meta.trainingSteps + epochs * samples.length, 0, Number.MAX_SAFE_INTEGER, 'trainingSteps');
    networkInteger(meta.trainingSamples + samples.length, 0, Number.MAX_SAFE_INTEGER, 'trainingSamples');
    networkInteger(meta.epochs + epochs, 0, Number.MAX_SAFE_INTEGER, 'epochs');
    var white = new Float64Array(h), black = new Float64Array(h);
    function loss() {
      var total = 0;
      for (var n = 0; n < prepared.length; n++) {
        var item = prepared[n];
        var raw = networkForward(item.position, model, white, black);
        var residual = NETWORK_LIMIT * Math.tanh(raw * NETWORK_SCALE / NETWORK_LIMIT);
        var error = networkProbability(item.baseline + item.sign * residual) - item.target;
        total += error * error;
      }
      return total / prepared.length;
    }
    function boundedWeight(value) { return Math.max(-16, Math.min(16, value)); }

    var inputs = model.inputWeights, bias = model.hiddenBias, output = model.outputWeights;
    var gIn = new Float64Array(inputs.length), gBias = new Float64Array(h), gOut = new Float64Array(h);
    var mIn, vIn, mBias, vBias, mOut, vOut, step = 0;
    if (optimizer === 'adam') {
      mIn = new Float64Array(inputs.length); vIn = new Float64Array(inputs.length);
      mBias = new Float64Array(h); vBias = new Float64Array(h); mOut = new Float64Array(h); vOut = new Float64Array(h);
    }
    var touched = new Uint8Array(NETWORK_INPUTS), rows = [];
    var B1 = 0.9, B2 = 0.999, EPS = 1e-8;
    function update(weights, grads, m, v, index, scale, c1, c2) {
      var g = grads[index] * scale;
      if (decay && weights !== bias) weights[index] -= rate * decay * weights[index];
      if (optimizer === 'sgd') weights[index] = boundedWeight(weights[index] - rate * g);
      else {
        m[index] = B1 * m[index] + (1 - B1) * g;
        v[index] = B2 * v[index] + (1 - B2) * g * g;
        weights[index] = boundedWeight(weights[index] - rate * (m[index] / c1) / (Math.sqrt(v[index] / c2) + EPS));
      }
      grads[index] = 0;
    }
    function applyBatch(count) {
      var scale = 1 / count, c1 = 1, c2 = 1, r, n;
      if (optimizer === 'adam') { step++; c1 = 1 - Math.pow(B1, step); c2 = 1 - Math.pow(B2, step); }
      for (n = 0; n < h; n++) { update(output, gOut, mOut, vOut, n, scale, c1, c2); update(bias, gBias, mBias, vBias, n, scale, c1, c2); }
      for (r = 0; r < rows.length; r++) {
        var base = rows[r] * h;
        for (n = 0; n < h; n++) update(inputs, gIn, mIn, vIn, base + n, scale, c1, c2);
        touched[rows[r]] = 0;
      }
      rows.length = 0;
    }
    function touch(offset) {
      var row = offset / h;
      if (!touched[row]) { touched[row] = 1; rows.push(row); }
    }

    var before = loss(), random = networkRandom(seed);
    for (e = 0; e < epochs; e++) {
      for (i = order.length - 1; i > 0; i--) {
        j = Math.floor(random() * (i + 1));
        var swap = order[i]; order[i] = order[j]; order[j] = swap;
      }
      var inBatch = 0;
      for (i = 0; i < order.length; i++) {
        var item = prepared[order[i]];
        var raw = networkForward(item.position, model, white, black);
        var bounded = Math.tanh(raw * NETWORK_SCALE / NETWORK_LIMIT);
        var prediction = networkProbability(item.baseline + item.sign * NETWORK_LIMIT * bounded);
        var delta = 2 * (prediction - item.target) * prediction * (1 - prediction) * item.sign * (1 - bounded * bounded);
        for (k = 0; k < item.whiteFeatures.length; k++) { touch(item.whiteFeatures[k]); touch(item.blackFeatures[k]); }
        for (j = 0; j < h; j++) {
          gOut[j] += delta * (white[j] - black[j]);
          var dw = white[j] > 0 && white[j] < 1 ? delta * output[j] : 0;
          var db = black[j] > 0 && black[j] < 1 ? -delta * output[j] : 0;
          gBias[j] += dw + db;
          if (dw !== 0) for (k = 0; k < item.whiteFeatures.length; k++) gIn[item.whiteFeatures[k] + j] += dw;
          if (db !== 0) for (k = 0; k < item.blackFeatures.length; k++) gIn[item.blackFeatures[k] + j] += db;
        }
        if (++inBatch === batchSize) { applyBatch(inBatch); inBatch = 0; }
      }
      if (inBatch) applyBatch(inBatch);
    }
    meta.trainingSteps += epochs * samples.length;
    meta.trainingSamples += samples.length;
    meta.epochs += epochs;
    networkVersion++;
    clearTT();
    return { lossBefore: before, lossAfter: loss(), epochs: epochs, samples: samples.length,
      optimizer: optimizer, batchSize: batchSize, learningRate: rate, weightDecay: decay };
  }

  /* ---------- static exchange evaluation ---------- */
  var seeRemoved = new Int8Array(128);
  var seeTouched = new Int32Array(40);
  var seeGain = new Int32Array(40);

  function leastValuableAttacker(pos, sq, side) {
    var bd = pos.board, i, d, t, p;
    // pawns
    if (side === WHITE) {
      t = sq - 15; if (onBoard(t) && !seeRemoved[t] && bd[t] === P) return t;
      t = sq - 17; if (onBoard(t) && !seeRemoved[t] && bd[t] === P) return t;
    } else {
      t = sq + 15; if (onBoard(t) && !seeRemoved[t] && bd[t] === (P | BLACK)) return t;
      t = sq + 17; if (onBoard(t) && !seeRemoved[t] && bd[t] === (P | BLACK)) return t;
    }
    for (i = 0; i < 8; i++) {
      t = sq + KNIGHT_OFF[i];
      if (onBoard(t) && !seeRemoved[t] && bd[t] === (N | side)) return t;
    }
    // sliders: each ray is walked once, noting a queen for after the rooks
    var queen = -1;
    for (i = 0; i < 4; i++) {
      d = BISHOP_OFF[i]; t = sq + d;
      while (onBoard(t)) {
        p = bd[t];
        if (p && !seeRemoved[t]) {
          if (p === (B | side)) return t;
          if (p === (Q | side) && queen < 0) queen = t;
          break;
        }
        t += d;
      }
    }
    for (i = 0; i < 4; i++) {
      d = ROOK_OFF[i]; t = sq + d;
      while (onBoard(t)) {
        p = bd[t];
        if (p && !seeRemoved[t]) {
          if (p === (R | side)) return t;
          if (p === (Q | side) && queen < 0) queen = t;
          break;
        }
        t += d;
      }
    }
    if (queen >= 0) return queen;
    for (i = 0; i < 8; i++) {
      t = sq + KING_OFF[i];
      if (onBoard(t) && !seeRemoved[t] && bd[t] === (K | side)) return t;
    }
    return -1;
  }

  // Static exchange result of a move in centipawns. Quiet moves are scored only
  // when quietToo is set: then the value says whether the moved piece hangs.
  function see(pos, m, quietToo) {
    var from = mFrom(m), to = mTo(m), bd = pos.board;
    var us = pos.side, them = us ^ BLACK;
    var nTouched = 0, d = 0;

    var captured = mEp(m) ? P : (mCap(m) & 7);
    if (!captured && !mPromo(m) && !quietToo) return 0;

    seeGain[0] = SEE_VAL[captured];
    seeRemoved[from] = 1; seeTouched[nTouched++] = from;
    if (mEp(m)) {
      var epSq = to + (us === WHITE ? -16 : 16);
      seeRemoved[epSq] = 1; seeTouched[nTouched++] = epSq;
    }
    var attackerVal = SEE_VAL[bd[from] & 7];
    if (mPromo(m)) { seeGain[0] += SEE_VAL[mPromo(m)] - SEE_VAL[P]; attackerVal = SEE_VAL[mPromo(m)]; }

    var side = them;
    while (true) {
      d++;
      if (d >= 38) break;
      seeGain[d] = attackerVal - seeGain[d - 1];
      var lva = leastValuableAttacker(pos, to, side);
      if (lva < 0) break;
      // a king may not capture into a square the other side still defends
      if ((bd[lva] & 7) === K) {
        seeRemoved[lva] = 1; seeTouched[nTouched++] = lva;
        if (leastValuableAttacker(pos, to, side ^ BLACK) >= 0) { d--; break; }
      } else {
        seeRemoved[lva] = 1; seeTouched[nTouched++] = lva;
      }
      attackerVal = SEE_VAL[bd[lva] & 7];
      side ^= BLACK;
    }
    while (nTouched-- > 0) seeRemoved[seeTouched[nTouched]] = 0;
    while (--d > 0) seeGain[d - 1] = -Math.max(-seeGain[d - 1], seeGain[d]);
    return seeGain[0];
  }

  /* ===================== Search ===================== */
  var MATE = 30000;
  var INF = 1000000;

  var TT_BITS = Math.max(10, Math.min(24, (config.ttBits | 0) || 21));
  var TT_SIZE = 1 << TT_BITS;
  var TT_MASK = TT_SIZE - 1;
  // two buckets per slot: [0] depth-preferred, [1] always-replace
  var ttKey = new Int32Array(TT_SIZE * 2);
  var ttMove = new Int32Array(TT_SIZE * 2);
  var ttScore = new Int32Array(TT_SIZE * 2);
  var ttDepth = new Int8Array(TT_SIZE * 2);
  var ttFlag = new Int8Array(TT_SIZE * 2);
  // The position's static evaluation, so a revisit need not evaluate again.
  var NO_EVAL = -32768;
  var ttEval = new Int16Array(TT_SIZE * 2).fill(NO_EVAL);

  var TT_EXACT = 1, TT_LOWER = 2, TT_UPPER = 3;
  var MAX_PLY = 96;

  var killers = [];
  for (var ki = 0; ki < MAX_PLY + 8; ki++) killers.push([0, 0]);
  var historyTbl = new Int32Array(16 * 128);
  // Continuation history: how good a quiet move was after a given previous
  // move (piece and square of each), so replies are ordered by context.
  var contHist = new Int16Array(768 * 768);
  // Piece (12 kinds) and square (64) as 0..767.
  function pieceSquare(piece, sq) { return (((piece & 8) ? 6 : 0) + (piece & 7) - 1) * 64 + (sq >> 4) * 8 + (sq & 7); }
  function prevContKey(pos) {
    var n = pos.history.length;
    if (!n) return -1;
    var to = mTo(pos.history[n - 1].move), pc = pos.board[to];
    return pc ? pieceSquare(pc, to) * 768 : -1;
  }
  var HIST_MAX = 16384;
  // History updates pull toward the bonus and never pass HIST_MAX ("gravity").
  function histUpdate(table, i, bonus) { table[i] += bonus - table[i] * Math.abs(bonus) / HIST_MAX; }
  var counterMove = new Int32Array(16 * 128);
  var evalStack = new Int32Array(MAX_PLY + 8);
  // Correction history: how far searches have found the static evaluation to
  // be off in positions with this pawn structure and side to move, as a
  // running average in 1/256 pawn units, added to later static evaluations.
  var CORR_SIZE = 16384, CORR_GRAIN = 256, CORR_LIMIT = 64 * CORR_GRAIN;
  var corrHist = new Int32Array(2 * CORR_SIZE);
  function corrIndex(pos) { return (pos.side ? CORR_SIZE : 0) + (pos.pawnHash & (CORR_SIZE - 1)); }
  function corrected(pos, ev) { return ev + (corrHist[corrIndex(pos)] / CORR_GRAIN | 0); }
  function corrUpdate(pos, diff, depth) {
    var i = corrIndex(pos), w = Math.min(16, depth + 1);
    var v = (corrHist[i] * (256 - w) + diff * CORR_GRAIN * w) / 256 | 0;
    corrHist[i] = v > CORR_LIMIT ? CORR_LIMIT : v < -CORR_LIMIT ? -CORR_LIMIT : v;
  }

  var nodes = 0, stopFlag = false, deadline = 0, searchAborted = false, depthDone = 0, hardNodes = 0;
  // Optional shared Int32Array: a non-zero first element stops the search from another thread.
  var externalStop = null;

  // precomputed reduction table for late move reductions
  var LMR = [];
  for (var ld = 0; ld < 64; ld++) {
    LMR[ld] = new Int8Array(64);
    for (var lm = 0; lm < 64; lm++) {
      if (ld < 3 || lm < 2) LMR[ld][lm] = 0;
      else LMR[ld][lm] = Math.min(ld - 1, Math.round(0.80 + Math.log(ld) * Math.log(lm) / 2.20));
    }
  }
  var FUTILITY = [0, 110, 210, 320];
  var LMP = [0, 5, 8, 13, 20, 29, 40];

  function clearTT() {
    ttKey.fill(0); ttMove.fill(0); ttScore.fill(0); ttDepth.fill(0); ttFlag.fill(0); ttEval.fill(NO_EVAL);
    historyTbl.fill(0); counterMove.fill(0); contHist.fill(0); corrHist.fill(0);
    for (var i = 0; i < killers.length; i++) { killers[i][0] = 0; killers[i][1] = 0; }
  }

  function isRepetition(pos) {
    var h = pos.hash;
    var start = pos.repList.length - 1 - pos.half;
    if (start < 0) start = 0;
    for (var i = pos.repList.length - 2; i >= start; i--) {
      if (pos.repList[i] === h) return true;
    }
    return false;
  }

  function prevMoveKey(pos) {
    var n = pos.history.length;
    if (!n) return -1;
    var pm = pos.history[n - 1].move;
    var to = mTo(pm);
    var pc = pos.board[to];
    if (!pc) return -1;
    return (pc & 15) * 128 + to;
  }

  // Low key half selects the slot; the high half (never zero) verifies it.
  function ttCheck(pos) { return (pos.hash2 | 1) | 0; }

  function ttProbe(pos, depth, alpha, beta, ply, out) {
    var base = (pos.hash & TT_MASK) * 2, check = ttCheck(pos);
    out.move = 0; out.cut = false; out.found = false; out.eval = NO_EVAL; out.flag = 0;
    for (var b = 0; b < 2; b++) {
      var i = base + b;
      if (ttKey[i] !== check) continue;
      out.move = ttMove[i];
      out.found = true;
      out.eval = ttEval[i];
      var s = ttScore[i];
      if (s > MATE - 200) s -= ply;
      else if (s < -MATE + 200) s += ply;
      var fl = ttFlag[i];
      out.score = s; out.flag = fl; out.depth = ttDepth[i];
      if (ttDepth[i] >= depth && ply > 0) {
        if (fl === TT_EXACT || (fl === TT_LOWER && s >= beta) || (fl === TT_UPPER && s <= alpha)) {
          out.score = s;
          out.cut = true;
          return;
        }
      }
      return;
    }
  }

  function ttStore(pos, depth, score, flag, move, ply, ev) {
    var base = (pos.hash & TT_MASK) * 2, check = ttCheck(pos);
    var s = score;
    if (s > MATE - 200) s += ply;
    else if (s < -MATE + 200) s -= ply;
    if (ev === undefined) ev = NO_EVAL;
    // bucket 0 keeps the deepest entry, bucket 1 always takes the newest; a
    // much shallower result (from quiescence) never replaces a deep one
    var slot;
    if (ttKey[base] === check) {
      if (depth < ttDepth[base] - 3) { if (ev !== NO_EVAL) ttEval[base] = ev; return; }
      slot = base;
    } else slot = depth >= ttDepth[base] ? base : base + 1;
    if (!move && ttKey[slot] === check) move = ttMove[slot];
    if (ev === NO_EVAL && ttKey[slot] === check) ev = ttEval[slot];
    ttKey[slot] = check;
    ttEval[slot] = ev;
    ttMove[slot] = move;
    ttScore[slot] = s;
    ttDepth[slot] = depth > 127 ? 127 : depth;
    ttFlag[slot] = flag;
  }

  // One score buffer per ply: a node's scores are only used by its own move
  // loop, and every search below it runs at a higher ply.
  var scoreBuf = [];
  for (var sbi = 0; sbi <= MAX_PLY + 1; sbi++) scoreBuf.push(new Int32Array(256));
  function scoreMoves(pos, moves, ttM, ply, counterKey, contKey) {
    var scores = moves.length <= 256 ? scoreBuf[ply] : new Int32Array(moves.length);
    var k0 = killers[ply][0], k1 = killers[ply][1];
    var cm = counterKey >= 0 ? counterMove[counterKey] : 0;
    for (var i = 0; i < moves.length; i++) {
      var m = moves[i], s;
      if (m === ttM) s = 10000000;
      else if (mCap(m) || mEp(m) || mPromo(m)) {
        var victim = mEp(m) ? P : (mCap(m) & 7);
        var attacker = pos.board[mFrom(m)] & 7;
        var base = VAL[victim] * 12 - VAL[attacker];
        if (mPromo(m)) base += VAL[mPromo(m)] * 8;
        // losing captures get sorted behind the quiet moves (taking a piece
        // worth at least the capturer's value cannot lose material)
        s = (!mPromo(m) && SEE_VAL[victim] >= SEE_VAL[attacker]) || see(pos, m) >= 0 ? 5000000 + base : 100 + base;
      }
      else if (m === k0) s = 4000000;
      else if (m === k1) s = 3900000;
      else if (m === cm) s = 3800000;
      else {
        var pc = pos.board[mFrom(m)];
        s = 1000 + historyTbl[(pc & 15) * 128 + mTo(m)] + (contKey >= 0 ? contHist[contKey + pieceSquare(pc, mTo(m))] : 0);
      }
      scores[i] = s;
    }
    return scores;
  }

  function pickMove(moves, scores, i) {
    var best = i;
    for (var j = i + 1; j < moves.length; j++) if (scores[j] > scores[best]) best = j;
    if (best !== i) {
      var tm = moves[i]; moves[i] = moves[best]; moves[best] = tm;
      var ts = scores[i]; scores[i] = scores[best]; scores[best] = ts;
    }
  }

  function checkTime() {
    if ((nodes & 1023) === 0) {
      // The clock never interrupts the first iteration: a searched move beats a guess.
      if (stopFlag || (externalStop && externalStop[0] !== 0) || (depthDone > 0 && (Date.now() >= deadline || (hardNodes && nodes >= hardNodes)))) searchAborted = true;
    }
    return searchAborted;
  }

  function quiesce(pos, alpha, beta, ply) {
    nodes++;
    if (checkTime()) return 0;
    if (ply >= MAX_PLY) return evaluate(pos);

    var inChk = pos.inCheck(pos.side);
    if (pos.half >= 100 || isRepetition(pos)) {
      if (inChk && !pos.legalMoves().length) return -MATE + ply;
      return 0;
    }
    ttProbe(pos, 0, alpha, beta, ply, probeOut);
    if (probeOut.cut) return probeOut.score;
    var ttM = probeOut.move, rawEval = NO_EVAL, origAlpha = alpha;
    var stand = -INF;
    if (!inChk) {
      rawEval = probeOut.eval !== NO_EVAL ? probeOut.eval : evaluate(pos);
      stand = betterEval(corrected(pos, rawEval), probeOut);
      if (stand >= beta) { ttStore(pos, 0, stand, TT_LOWER, 0, ply, rawEval); return stand; }
      if (stand > alpha) alpha = stand;
      if (stand < alpha - 1000) return alpha;   // delta pruning
    }

    var moves = inChk ? pos.genMoves(false) : pos.genMoves(true);
    var scores = scoreMoves(pos, moves, ttM, ply, -1, -1);
    var best = stand, bestMove = 0, legal = 0;

    for (var i = 0; i < moves.length; i++) {
      pickMove(moves, scores, i);
      var m = moves[i];
      // skip captures that lose material outright (move ordering already
      // put them below 5,000,000; only the hash move needs checking)
      if (!inChk && (mCap(m) || mEp(m)) && (m === ttM ? see(pos, m) < 0 : scores[i] < 5000000)) continue;
      // a capture that cannot lift the score to alpha even if nothing is lost
      if (!inChk && !mPromo(m) && stand + VAL[mEp(m) ? P : (mCap(m) & 7)] + 200 <= alpha) continue;
      if (!pos.makeMove(m)) continue;
      legal++;
      var score = -quiesce(pos, -beta, -alpha, ply + 1);
      pos.unmakeMove();
      if (searchAborted) return 0;
      if (score > best) {
        best = score;
        bestMove = m;
        if (score > alpha) alpha = score;
        if (alpha >= beta) break;
      }
    }
    if (inChk && legal === 0) return -MATE + ply;
    ttStore(pos, 0, best, best >= beta ? TT_LOWER : best > origAlpha ? TT_EXACT : TT_UPPER, bestMove, ply, rawEval);
    return best;
  }

  // A stored search score bounds the true value, so where it lies on the
  // right side of the static evaluation it is the better estimate.
  function betterEval(ev, probe) {
    if (!probe.found || Math.abs(probe.score) > MATE - 200) return ev;
    var fl = probe.flag;
    if (fl === TT_EXACT || (fl === TT_LOWER && probe.score > ev) || (fl === TT_UPPER && probe.score < ev)) return probe.score;
    return ev;
  }

  function hasNonPawnMaterial(pos) {
    var bd = pos.board, us = pos.side;
    for (var sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      var p = bd[sq];
      if (!p || (p & BLACK) !== us) continue;
      var t = p & 7;
      if (t === N || t === B || t === R || t === Q) return true;
    }
    return false;
  }

  var probeOut = { move: 0, score: 0, cut: false, found: false, eval: NO_EVAL, flag: 0, depth: 0 };

  // excluded: a move to leave out (the singular-extension test searches the
  // position without the hash move).
  function search(pos, depth, alpha, beta, ply, allowNull, excluded) {
    if (checkTime()) return 0;
    nodes++;

    var isPV = beta - alpha > 1;

    if (ply > 0) {
      if (isRepetition(pos) || pos.half >= 100) {
        if (pos.inCheck(pos.side) && !pos.legalMoves().length) return -MATE + ply;
        return 0;
      }
      var mAlpha = alpha > -MATE + ply ? alpha : -MATE + ply;
      var mBeta = beta < MATE - ply - 1 ? beta : MATE - ply - 1;
      if (mAlpha >= mBeta) return mAlpha;
      alpha = mAlpha; beta = mBeta;
    }

    var inChk = pos.inCheck(pos.side);
    if (inChk && depth < 40) depth++;
    if (depth <= 0) return quiesce(pos, alpha, beta, ply);
    if (ply >= MAX_PLY - 1) return evaluate(pos);

    if (excluded) { probeOut.cut = false; probeOut.found = false; probeOut.move = 0; probeOut.eval = NO_EVAL; }
    else ttProbe(pos, depth, alpha, beta, ply, probeOut);
    if (probeOut.cut && !isPV) return probeOut.score;
    var ttM = probeOut.move, ttFound = probeOut.found, ttScoreV = probeOut.score, ttFlagV = probeOut.flag, ttDepthV = probeOut.depth;
    // With no hash move this node was not searched before: search it a
    // little shallower (internal iterative reduction).
    if (!ttM && depth >= 4 && !excluded) depth--;

    var rawEval = inChk ? NO_EVAL : probeOut.eval !== NO_EVAL ? probeOut.eval : evaluate(pos);
    var corrEval = inChk ? -INF : corrected(pos, rawEval);
    var staticEval = inChk ? -INF : betterEval(corrEval, probeOut);
    evalStack[ply] = inChk ? 0 : rawEval;
    // are we better off than we were two plies ago?
    var improving = !inChk && ply >= 2 && evalStack[ply - 2] !== 0 && rawEval > evalStack[ply - 2];

    if (!isPV && !inChk && !excluded) {
      // reverse futility / static null move
      if (depth <= 6 && staticEval - (85 * depth - (improving ? 40 : 0)) >= beta && Math.abs(beta) < MATE - 200)
        return staticEval;

      // razoring: hopeless position, verify with quiescence
      if (depth <= 2 && staticEval + 300 * depth < alpha) {
        var razorScore = quiesce(pos, alpha, alpha + 1, ply);
        if (searchAborted) return 0;
        if (razorScore < alpha) return razorScore;
      }

      // null move pruning
      if (allowNull && depth >= 3 && staticEval >= beta && hasNonPawnMaterial(pos)) {
        var savedEp = pos.ep, savedHash = pos.hash, savedHash2 = pos.hash2;
        pos.side ^= BLACK;
        pos.hash = (pos.hash ^ ZSIDE ^ (savedEp >= 0 ? ZEP[savedEp] : 0)) >>> 0;
        pos.hash2 = (pos.hash2 ^ ZSIDE2 ^ (savedEp >= 0 ? ZEP2[savedEp] : 0)) >>> 0;
        pos.ep = -1;
        pos.repList.push(pos.hash);
        var Rn = 3 + (depth / 5 | 0) + Math.min(2, (staticEval - beta) / 220 | 0);
        var nullScore = -search(pos, depth - 1 - Rn, -beta, -beta + 1, ply + 1, false);
        pos.repList.pop();
        pos.side ^= BLACK;
        pos.ep = savedEp;
        pos.hash = savedHash;
        pos.hash2 = savedHash2;
        if (searchAborted) return 0;
        if (nullScore >= beta) return Math.abs(nullScore) > MATE - 200 ? beta : nullScore;
      }
    }

    // Singular extension: if every move but the hash move fails well below
    // the hash move's score, the hash move is the only good one, so search it
    // a ply deeper.
    var singularExt = 0;
    if (ply > 0 && !excluded && depth >= 8 && ttM && ttFound && ttDepthV >= depth - 3 &&
        (ttFlagV === TT_LOWER || ttFlagV === TT_EXACT) && Math.abs(ttScoreV) < MATE - 200) {
      var singularBeta = ttScoreV - 2 * depth;
      var singularScore = search(pos, (depth - 1) >> 1, singularBeta - 1, singularBeta, ply, false, ttM);
      if (searchAborted) return 0;
      if (singularScore < singularBeta) singularExt = 1;
      else if (singularBeta >= beta) return singularBeta;   // several moves beat beta
    }

    var counterKey = prevMoveKey(pos), contKey = prevContKey(pos);
    var moves = pos.genMoves(false);
    var scores = scoreMoves(pos, moves, ttM, ply, counterKey, contKey);
    var bestScore = -INF, bestMove = 0, legal = 0, quietCount = 0;
    var origAlpha = alpha;
    var quietsTried = [], quietPieces = [];

    for (var i = 0; i < moves.length; i++) {
      pickMove(moves, scores, i);
      var m = moves[i];
      if (m === excluded) continue;
      var quiet = !mCap(m) && !mPromo(m) && !mEp(m);
      var movingPiece = pos.board[mFrom(m)] & 15;

      // shallow pruning of clearly unpromising quiet moves
      if (!isPV && !inChk && quiet && legal > 0 && bestScore > -MATE + 200) {
        if (depth <= 6 && quietCount >= LMP[Math.min(6, depth)] * (improving ? 2 : 1)) { quietCount++; continue; }
        if (depth <= 3 && staticEval + FUTILITY[depth] <= alpha) { quietCount++; continue; }
      }
      // don't bother with captures that lose material at shallow depth, or
      // quiet moves that put a piece where it is lost
      if (!isPV && !inChk && !quiet && depth <= 5 && legal > 0 && see(pos, m) < -60 * depth) continue;
      if (!isPV && !inChk && quiet && depth <= 7 && legal > 0 && bestScore > -MATE + 200 && m !== ttM &&
          see(pos, m, true) < -30 * depth * depth) continue;

      if (!pos.makeMove(m)) continue;
      legal++;
      if (quiet) { quietCount++; quietsTried.push(m); quietPieces.push(movingPiece); }
      var score;

      if (legal === 1) {
        score = -search(pos, depth - 1 + (m === ttM ? singularExt : 0), -beta, -alpha, ply + 1, true);
      } else {
        var red = 0;
        if (quiet && depth >= 3 && legal > 2) {
          red = LMR[Math.min(63, depth)][Math.min(63, legal)];
          if (isPV) red -= 1;
          if (!improving) red += 1;
          if (m === killers[ply][0] || m === killers[ply][1]) red -= 1;
          var hv = historyTbl[movingPiece * 128 + mTo(m)] + (contKey >= 0 ? contHist[contKey + pieceSquare(movingPiece, mTo(m))] : 0);
          if (hv > 8000) red -= 1; else if (hv < -4000) red += 1;
          if (pos.inCheck(pos.side)) red -= 1;   // the move gives check
          if (red < 0) red = 0;
          if (red > depth - 2) red = depth - 2;
        } else if (!quiet && !isPV && depth >= 3 && legal > 2 && scores[i] < 5000000 && !pos.inCheck(pos.side)) {
          red = 1;   // a capture that loses material
        }
        score = -search(pos, depth - 1 - red, -alpha - 1, -alpha, ply + 1, true);
        if (score > alpha && red > 0) score = -search(pos, depth - 1, -alpha - 1, -alpha, ply + 1, true);
        if (score > alpha && score < beta) score = -search(pos, depth - 1, -beta, -alpha, ply + 1, true);
      }
      pos.unmakeMove();
      if (searchAborted) return 0;

      if (score > bestScore) {
        bestScore = score;
        bestMove = m;
        if (score > alpha) {
          alpha = score;
          if (alpha >= beta) {
            if (quiet) {
              if (killers[ply][0] !== m) { killers[ply][1] = killers[ply][0]; killers[ply][0] = m; }
              var bonus = Math.min(1600, 32 * depth * depth);
              var hidx = movingPiece * 128 + mTo(m);
              histUpdate(historyTbl, hidx, bonus);
              if (counterKey >= 0) counterMove[counterKey] = m;
              if (contKey >= 0) histUpdate(contHist, contKey + pieceSquare(movingPiece, mTo(m)), bonus);
              // penalise the quiet moves that failed before this one
              for (var q = 0; q < quietsTried.length - 1; q++) {
                histUpdate(historyTbl, quietPieces[q] * 128 + mTo(quietsTried[q]), -bonus);
                if (contKey >= 0) histUpdate(contHist, contKey + pieceSquare(quietPieces[q], mTo(quietsTried[q])), -bonus);
              }
            }
            break;
          }
        }
      }
    }

    if (legal === 0) return excluded ? alpha : inChk ? -MATE + ply : 0;
    if (excluded) return bestScore;

    // Teach the correction history what this search found, when the result
    // says something about the evaluation: not after a capture or promotion
    // was best, and not when the bound points the wrong way to tell.
    if (!inChk && (!bestMove || (!mCap(bestMove) && !mPromo(bestMove) && !mEp(bestMove))) &&
        Math.abs(bestScore) < MATE - 200 &&
        !(bestScore >= beta && bestScore <= corrEval) && !(bestScore <= origAlpha && bestScore >= corrEval)) {
      corrUpdate(pos, bestScore - corrEval, depth);
    }

    ttStore(pos, depth, bestScore,
      bestScore <= origAlpha ? TT_UPPER : (bestScore >= beta ? TT_LOWER : TT_EXACT),
      bestMove, ply, rawEval);

    return bestScore;
  }

  function extractPV(pos, maxLen) {
    var pv = [], made = 0;
    for (var i = 0; i < maxLen; i++) {
      var base = (pos.hash & TT_MASK) * 2, m = 0, check = ttCheck(pos);
      for (var b = 0; b < 2; b++) {
        if (ttKey[base + b] === check && ttMove[base + b]) { m = ttMove[base + b]; break; }
      }
      if (!m) break;
      var legal = pos.legalMoves(), found = false;
      for (var j = 0; j < legal.length; j++) if (legal[j] === m) { found = true; break; }
      if (!found) break;
      pv.push(m);
      pos.makeMove(m);
      made++;
    }
    while (made-- > 0) pos.unmakeMove();
    return pv;
  }

  function think(pos, opts) {
    opts = opts || {};
    var maxDepth = opts.maxDepth || 64;
    var moveTime = opts.moveTime || 1500;
    var onInfo = opts.onInfo;

    nodes = 0;
    stopFlag = false;
    searchAborted = false;
    depthDone = 0;
    deadline = Date.now() + moveTime;
    // Node limits (for data generation): stop deepening after softNodes, and
    // abandon an unfinished iteration after hardNodes.
    hardNodes = opts.hardNodes || 0;
    evalStack.fill(0);
    var t0 = Date.now();

    var rootMoves = pos.legalMoves();
    if (!rootMoves.length) return { best: 0, score: pos.inCheck(pos.side) ? -MATE : 0, depth: 0, nodes: 0, time: 0, list: [] };
    // excludeMoves: search every legal move except these (used to score the
    // best alternative to a move). The result is not stored for the root.
    var excluding = !!(opts.excludeMoves && opts.excludeMoves.length);
    if (excluding) {
      rootMoves = rootMoves.filter(function (m) { return opts.excludeMoves.indexOf(m) < 0; });
      if (!rootMoves.length) return { best: 0, score: null, depth: 0, nodes: 0, time: 0, list: [] };
    }

    var best = rootMoves[0], bestScore = 0, completedDepth = 0;
    var list = rootMoves.map(function (m) { return { move: m, score: -INF }; });
    // softTime (clock games): stop deepening once this much time has gone,
    // scaled up while the best move keeps changing or the score is falling
    // and down once it has settled. moveTime stays the hard limit.
    var softTime = opts.softTime || 0, stable = 0, prevBest = 0, prevScore = 0;

    for (var d = 1; d <= maxDepth; d++) {
      var window = 32;
      var alpha0 = (d >= 5) ? bestScore - window : -INF;
      var beta0 = (d >= 5) ? bestScore + window : INF;
      var iterList, iterBest, iterBestScore;

      for (var attempt = 0; attempt < 6; attempt++) {
        var alpha = alpha0, beta = beta0;
        iterList = []; iterBest = 0; iterBestScore = -INF;
        var ordered = list.slice().sort(function (a, b) { return b.score - a.score; });

        for (var i = 0; i < ordered.length; i++) {
          var m = ordered[i].move;
          if (!pos.makeMove(m)) continue;
          var sc;
          if (i === 0) sc = -search(pos, d - 1, -beta, -alpha, 1, true);
          else {
            sc = -search(pos, d - 1, -alpha - 1, -alpha, 1, true);
            if (sc > alpha && sc < beta) sc = -search(pos, d - 1, -beta, -alpha, 1, true);
          }
          pos.unmakeMove();
          if (searchAborted) break;
          iterList.push({ move: m, score: sc });
          if (sc > iterBestScore) { iterBestScore = sc; iterBest = m; if (sc > alpha) alpha = sc; }
        }

        if (searchAborted) {
          // An unfinished iteration still counts when a move searched at
          // the new depth beat the previous best move's new score.
          if (iterList.length > 1 && iterBest && iterBest !== ordered[0].move && iterList[0].move === ordered[0].move &&
              iterBestScore > iterList[0].score && iterBestScore > alpha0 && iterBestScore < beta0) {
            best = iterBest; bestScore = iterBestScore;
          }
          break;
        }
        // aspiration window failed — widen and try again
        if (iterBestScore <= alpha0 && alpha0 > -INF) { window *= 4; alpha0 = iterBestScore - window; continue; }
        if (iterBestScore >= beta0 && beta0 < INF) { window *= 4; beta0 = iterBestScore + window; continue; }
        break;
      }

      if (searchAborted) break;

      list = iterList;
      best = iterBest;
      bestScore = iterBestScore;
      completedDepth = d;
      depthDone = d;
      // record the root so the principal variation can be walked out of the table
      if (!excluding) ttStore(pos, d, bestScore, TT_EXACT, best, 0);

      if (onInfo) {
        onInfo({ depth: d, score: bestScore, nodes: nodes, time: Date.now() - t0, pv: extractPV(pos, 10), best: best });
      }
      if (Math.abs(bestScore) > MATE - 200) break;
      if (softTime) {
        stable = (d > 1 && best === prevBest) ? stable + 1 : 0;
        var scale = Math.max(0.5, 1.5 - 0.1 * stable);
        var drop = d > 1 ? prevScore - bestScore : 0;
        if (drop > 0) scale *= 1 + Math.min(drop, 100) / 200;
        prevBest = best; prevScore = bestScore;
        if (Date.now() - t0 > Math.min(softTime * scale, moveTime * 0.7)) break;
      }
      else if (Date.now() - t0 > moveTime * 0.5) break;
      if (opts.softNodes && nodes >= opts.softNodes) break;
    }

    list.sort(function (a, b) { return b.score - a.score; });
    return { best: best, score: bestScore, depth: completedDepth, nodes: nodes, time: Date.now() - t0, list: list };
  }

  /* ===================== Opening book ===================== */
  var BOOK_LINES = [
    'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O',
    'e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 Nd6 Bxc6 dxc6 dxe5 Nf5',
    'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O',
    'e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5 exd5 Na5 Bb5+ c6',
    'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nxc6 bxc6 e5 Qe7',
    'e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 d4 d5 Bd3 Be7',
    'e4 e5 Nc3 Nf6 f4 d5 fxe5 Nxe4 Nf3 Be7',
    'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be2 e5',
    'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6 c4 Nf6 Nc3 d6',
    'e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7 Be3 a6',
    'e4 c5 Nc3 Nc6 g3 g6 Bg2 Bg7 d3 d6',
    'e4 c5 c3 d5 exd5 Qxd5 d4 Nf6 Nf3 e6',
    'e4 e6 d4 d5 Nc3 Nf6 Bg5 Be7 e5 Nfd7 Bxe7 Qxe7',
    'e4 e6 d4 d5 Nd2 c5 exd5 exd5 Ngf3 Nc6',
    'e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6',
    'e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5',
    'e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6 Nf3 c6 Bc4 Bf5',
    'e4 Nf6 e5 Nd5 d4 d6 Nf3 g6 Bc4 Nb6',
    'e4 d6 d4 Nf6 Nc3 g6 Nf3 Bg7 Be2 O-O',
    'e4 g6 d4 Bg7 Nc3 d6 f4 Nf6 Nf3 O-O',
    'e4 e5 f4 exf4 Nf3 g5 h4 g4 Ne5 Nf6',
    'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6',
    'd4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5 e3 e6',
    'd4 d5 c4 dxc4 Nf3 Nf6 e3 e6 Bxc4 c5 O-O a6',
    'd4 d5 c4 e6 Nc3 c6 Nf3 Nf6 e3 Nbd7',
    'd4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5',
    'd4 Nf6 c4 e6 Nf3 b6 g3 Bb7 Bg2 Be7 O-O O-O',
    'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5',
    'd4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7',
    'd4 Nf6 Nf3 e6 c4 b6 g3 Bb7 Bg2 Be7',
    'd4 f5 g3 Nf6 Bg2 g6 Nf3 Bg7 O-O O-O c4 d6',
    'd4 e6 c4 f5 g3 Nf6 Bg2 Be7 Nf3 O-O',
    'c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5 cxd5 Nxd5',
    'c4 Nf6 Nc3 e6 Nf3 d5 d4 Be7 Bg5 O-O',
    'c4 c5 Nf3 Nf6 Nc3 Nc6 g3 g6 Bg2 Bg7',
    'Nf3 d5 g3 Nf6 Bg2 e6 O-O Be7 d3 O-O',
    'Nf3 Nf6 c4 e6 Nc3 d5 d4 Be7 Bf4 O-O',
    'g3 d5 Nf3 Nf6 Bg2 e6 O-O Be7 d3 O-O'
  ];
  var BOOK = null;

  function stripSAN(s) { return s.replace(/[+#!?]/g, ''); }

  function parseSAN(pos, sanRaw) {
    var san = stripSAN(sanRaw);
    var legal = pos.legalMoves(), i;
    if (san === 'O-O' || san === 'O-O-O') {
      var wantFile = san === 'O-O' ? 6 : 2;
      for (i = 0; i < legal.length; i++)
        if (mCastle(legal[i]) && (mTo(legal[i]) & 15) === wantFile) return legal[i];
      return 0;
    }
    var promo = 0;
    var eq = san.indexOf('=');
    if (eq >= 0) { promo = ' PNBRQK'.indexOf(san[eq + 1]); san = san.slice(0, eq); }
    var type = P, body = san;
    if ('NBRQK'.indexOf(san[0]) >= 0) { type = ' PNBRQK'.indexOf(san[0]); body = san.slice(1); }
    body = body.replace('x', '');
    var dest = body.slice(-2);
    var disamb = body.slice(0, -2);
    var destSq = algToSq(dest);
    var dFile = -1, dRank = -1;
    for (i = 0; i < disamb.length; i++) {
      var ch = disamb[i];
      if (ch >= 'a' && ch <= 'h') dFile = ch.charCodeAt(0) - 97;
      else if (ch >= '1' && ch <= '8') dRank = ch.charCodeAt(0) - 49;
    }
    for (i = 0; i < legal.length; i++) {
      var m = legal[i];
      if (mTo(m) !== destSq) continue;
      if ((pos.board[mFrom(m)] & 7) !== type) continue;
      if (promo && mPromo(m) !== promo) continue;
      if (!promo && mPromo(m) && mPromo(m) !== Q) continue;
      if (dFile >= 0 && (mFrom(m) & 15) !== dFile) continue;
      if (dRank >= 0 && (mFrom(m) >> 4) !== dRank) continue;
      return m;
    }
    return 0;
  }

  function bookKey(pos) {
    var f = pos.fen().split(' ');
    return f[0] + ' ' + f[1] + ' ' + f[2] + ' ' + f[3];
  }

  function buildBook() {
    BOOK = {};
    for (var i = 0; i < BOOK_LINES.length; i++) {
      var p = new Position();
      var toks = BOOK_LINES[i].split(' ');
      for (var j = 0; j < toks.length; j++) {
        var m = parseSAN(p, toks[j]);
        if (!m) break;
        var key = bookKey(p);
        var entry = BOOK[key] || (BOOK[key] = []);
        var f = mFrom(m), t = mTo(m), pr = mPromo(m), dup = false;
        for (var k = 0; k < entry.length; k++)
          if (entry[k].f === f && entry[k].t === t && entry[k].p === pr) { entry[k].n++; dup = true; break; }
        if (!dup) entry.push({ f: f, t: t, p: pr, n: 1 });
        p.makeMove(m);
      }
    }
  }

  function bookMove(pos) {
    if (!BOOK) buildBook();
    var entry = BOOK[bookKey(pos)];
    if (!entry || !entry.length) return 0;
    var total = 0, i;
    for (i = 0; i < entry.length; i++) total += entry[i].n;
    var r = Math.random() * total, acc = 0, pick = entry[0];
    for (i = 0; i < entry.length; i++) { acc += entry[i].n; if (r <= acc) { pick = entry[i]; break; } }
    var legal = pos.legalMoves();
    for (i = 0; i < legal.length; i++)
      if (mFrom(legal[i]) === pick.f && mTo(legal[i]) === pick.t && mPromo(legal[i]) === pick.p) return legal[i];
    return 0;
  }

  // Every legal move that the opening book contains for this position.
  function bookMoves(pos) {
    if (!BOOK) buildBook();
    var entry = BOOK[bookKey(pos)], out = [];
    if (!entry) return out;
    var legal = pos.legalMoves();
    for (var i = 0; i < legal.length; i++)
      for (var j = 0; j < entry.length; j++)
        if (mFrom(legal[i]) === entry[j].f && mTo(legal[i]) === entry[j].t && mPromo(legal[i]) === entry[j].p) { out.push(legal[i]); break; }
    return out;
  }

  /* ---- level-based move choice ----
     level: 1-5, or a config { depth, time, slack, wobble, blunder, book, bookPlies }.
     slack/wobble choose among near-best moves; blunder picks any searched move. */
  function chooseMove(pos, level, onInfo) {
    var cfg = (level && typeof level === 'object') ? level : (LEVELS[level] || LEVELS[3]);
    var bookPlies = cfg.bookPlies === undefined ? 16 : cfg.bookPlies;
    if (cfg.book !== false && (pos.repList.length - 1) < bookPlies) {
      var bm = bookMove(pos);
      if (bm) return { best: bm, score: 0, depth: 0, nodes: 0, time: 0, book: true, list: [{ move: bm, score: 0 }] };
    }
    var res = think(pos, { maxDepth: cfg.depth, moveTime: cfg.time, onInfo: onInfo });
    if (!res.list.length) return res;
    var top = res.list[0].score;
    var pool = [];
    for (var i = 0; i < res.list.length; i++) {
      if (top - res.list[i].score <= cfg.slack) pool.push(res.list[i]);
    }
    if (cfg.blunder > 0 && res.list.length > 1 && Math.random() < cfg.blunder) {
      var wild = res.list[1 + ((Math.random() * (res.list.length - 1)) | 0)];
      res.best = wild.move;
      res.score = wild.score;
    } else if (cfg.slack > 0 && pool.length > 1 && Math.random() < cfg.wobble) {
      var pick = pool[1 + ((Math.random() * (pool.length - 1)) | 0)];
      res.best = pick.move;
      res.score = pick.score;
    }
    return res;
  }

  var LEVELS = {
    1: { name: 'Skittles', depth: 2, time: 150, slack: 250, wobble: 0.85, book: false },
    2: { name: 'Club', depth: 4, time: 400, slack: 120, wobble: 0.60 },
    3: { name: 'Expert', depth: 8, time: 1000, slack: 40, wobble: 0.35 },
    4: { name: 'Master', depth: 20, time: 2500, slack: 12, wobble: 0.12 },
    5: { name: 'Arbiter', depth: 64, time: 6000, slack: 0, wobble: 0 }
  };

  /* ===================== SAN ===================== */
  function toSAN(pos, m) {
    var from = mFrom(m), to = mTo(m);
    var pc = pos.board[from], type = pc & 7;
    var san;
    if (mCastle(m)) {
      san = (to & 15) === 6 ? 'O-O' : 'O-O-O';
    } else if (type === P) {
      san = (mCap(m) || mEp(m)) ? (sqToAlg(from)[0] + 'x' + sqToAlg(to)) : sqToAlg(to);
      if (mPromo(m)) san += '=' + ' PNBRQK'[mPromo(m)];
    } else {
      var letter = ' PNBRQK'[type];
      var others = pos.legalMoves().filter(function (x) {
        return x !== m && mTo(x) === to && (pos.board[mFrom(x)] & 7) === type;
      });
      var disamb = '';
      if (others.length) {
        var sameFile = others.some(function (x) { return (mFrom(x) & 15) === (from & 15); });
        var sameRank = others.some(function (x) { return (mFrom(x) >> 4) === (from >> 4); });
        if (!sameFile) disamb = sqToAlg(from)[0];
        else if (!sameRank) disamb = sqToAlg(from)[1];
        else disamb = sqToAlg(from);
      }
      san = letter + disamb + ((mCap(m)) ? 'x' : '') + sqToAlg(to);
    }
    pos.makeMove(m);
    var opp = pos.side;
    if (pos.inCheck(opp)) san += pos.legalMoves().length ? '+' : '#';
    pos.unmakeMove();
    return san;
  }

  function gameStatus(pos) {
    var legal = pos.legalMoves();
    if (!legal.length) {
      if (pos.inCheck(pos.side)) return { over: true, result: pos.side === WHITE ? '0-1' : '1-0', reason: 'checkmate' };
      return { over: true, result: '1/2-1/2', reason: 'stalemate' };
    }
    if (pos.half >= 100) return { over: true, result: '1/2-1/2', reason: 'fifty-move rule' };
    var h = pos.hash, count = 0;
    for (var i = 0; i < pos.repList.length; i++) if (pos.repList[i] === h) count++;
    if (count >= 3) return { over: true, result: '1/2-1/2', reason: 'threefold repetition' };
    // insufficient material
    var bd = pos.board, pieces = [];
    for (var sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      var p = bd[sq];
      if (p && (p & 7) !== K) pieces.push(p & 7);
    }
    if (!pieces.length) return { over: true, result: '1/2-1/2', reason: 'insufficient material' };
    if (pieces.length === 1 && (pieces[0] === N || pieces[0] === B))
      return { over: true, result: '1/2-1/2', reason: 'insufficient material' };
    return { over: false, legal: legal };
  }

  G.ChessAPI = {
    Position: Position, evaluate: evaluate, think: think, chooseMove: chooseMove,
    evaluateClassical: evaluateClassical, createNetwork: createNetwork, loadNetwork: loadNetwork, makeNnue: makeNnue, nnueBucket: nnueBucket,
    decodeNnue: function (model) { if (!model || model.format !== NNUE_FORMAT) throw new Error('Not an Arbiter NNUE model'); return validateNnue(model); },
    exportNetwork: exportNetwork, networkInfo: networkInfo, trainNetwork: trainNetwork,
    toSAN: toSAN, gameStatus: gameStatus, clearTT: clearTT, LEVELS: LEVELS,
    parseSAN: parseSAN, bookMove: bookMove, bookMoves: bookMoves, see: see,
    mFrom: mFrom, mTo: mTo, mPromo: mPromo, mCap: mCap, mEp: mEp, mCastle: mCastle,
    sqToAlg: sqToAlg, algToSq: algToSq, pieceChar: pieceChar, mk: mk,
    stop: function () { stopFlag = true; },
    setStopSignal: function (signal) { externalStop = signal || null; },
    MATE: MATE,
    P: P, N: N, B: B, R: R, Q: Q, K: K, WHITE: WHITE, BLACK: BLACK
  };
}


ChessCore.call(globalThis);
var self = globalThis;
/* ============================================================
   UCI driver — makes Arbiter a standard chess engine that any
   GUI or bot framework can talk to.

   Run:   node arbiter-engine.js
   Then:  uci
          position startpos moves e2e4 e7e5
          go movetime 3000
   ============================================================ */

var API = self.ChessAPI;
API.createEngine = function (config) {
  // Give training and match runners independent weights and search tables.
  var scope = {};
  ChessCore(scope, config);
  return scope.ChessAPI;
};

function moveToUci(m) {
  if (!m) return '0000';
  var s = API.sqToAlg(API.mFrom(m)) + API.sqToAlg(API.mTo(m));
  if (API.mPromo(m)) s += ' pnbrqk'[API.mPromo(m)];
  return s;
}

function uciToMove(p, uci) {
  var from = API.algToSq(uci.slice(0, 2));
  var to = API.algToSq(uci.slice(2, 4));
  var promo = uci.length > 4 ? ' pnbrqk'.indexOf(uci[4]) : 0;
  var legal = p.legalMoves();
  for (var i = 0; i < legal.length; i++) {
    if (API.mFrom(legal[i]) === from && API.mTo(legal[i]) === to && API.mPromo(legal[i]) === promo)
      return legal[i];
  }
  return 0;
}

function scoreString(score) {
  if (Math.abs(score) > API.MATE - 200) {
    var n = Math.ceil((API.MATE - Math.abs(score)) / 2);
    return 'mate ' + (score > 0 ? n : -n);
  }
  return 'cp ' + Math.round(score);
}

function pvString(p, pv) {
  var out = [], made = 0;
  for (var i = 0; i < pv.length; i++) {
    var legal = p.legalMoves(), ok = false;
    for (var j = 0; j < legal.length; j++) if (legal[j] === pv[i]) { ok = true; break; }
    if (!ok) break;
    out.push(moveToUci(pv[i]));
    p.makeMove(pv[i]);
    made++;
  }
  while (made-- > 0) p.unmakeMove();
  return out.join(' ');
}

function infoLine(p, info) {
  var nps = info.time > 0 ? Math.round(info.nodes / (info.time / 1000)) : 0;
  return 'info depth ' + info.depth + ' score ' + scoreString(info.score) + ' nodes ' + info.nodes +
    ' nps ' + nps + ' time ' + info.time + ' pv ' + pvString(p, info.pv);
}

function allocateTime(tokens, side, overhead) {
  var opt = {};
  for (var i = 1; i < tokens.length; i++) {
    var key = tokens[i];
    if (key === 'infinite' || key === 'ponder') continue;      // flags without a value
    if (key === 'searchmoves') break;
    opt[key] = parseInt(tokens[++i], 10);
  }

  if (tokens.indexOf('infinite') >= 0) return { time: 2147483647, depth: 64 };
  if (opt.movetime) return { time: opt.movetime, depth: 64 };
  if (opt.depth) return { time: 2147483647, depth: Math.max(1, Math.min(64, opt.depth)) };

  var white = side === API.WHITE;
  var left = white ? opt.wtime : opt.btime;
  var inc = (white ? opt.winc : opt.binc) || 0;
  if (!left) return { time: 2000, depth: 64 };

  // A clock: aim to spend about left/22 + most of the increment a move.
  // `soft` is when to stop deepening (think() scales it by how settled the
  // best move is); `time` is the hard limit, a few times that and never more
  // than a fraction of what is left. `overhead` covers the time lost between
  // the GUI and this process.
  overhead = overhead === undefined ? 30 : overhead;
  var togo = opt.movestogo ? Math.min(opt.movestogo, 40) : 22;
  var usable = Math.max(1, left - overhead);
  var base = usable / togo + inc * 0.8;
  var hard = Math.min(base * 4, usable * (togo === 1 ? 0.8 : 0.3));
  var soft = Math.min(base, hard);
  return { time: Math.max(10, Math.round(hard)), soft: Math.max(5, Math.round(soft)), depth: 64 };
}

function buildPosition(fen, moves) {
  var p = new API.Position(fen);
  for (var i = 0; i < moves.length; i++) p.makeMove(uciToMove(p, moves[i]));
  return p;
}

/* Search thread: owns its engine, transposition table and network. It is
   blocked while searching, so the UCI thread signals `stop` through shared memory. */
function runSearchWorker(threads) {
  var port = threads.parentPort;
  API.setStopSignal(new Int32Array(threads.workerData.stop));
  port.on('message', function (msg) {
    try {
      if (msg.type === 'model') API.loadNetwork(msg.model);
      else if (msg.type === 'newgame') API.clearTT();
      else if (msg.type === 'go') {
        var p = buildPosition(msg.fen, msg.moves);
        var onInfo = function (info) { port.postMessage({ type: 'line', line: infoLine(p, info) }); };
        var res = msg.skill < 5 ? API.chooseMove(p, msg.skill, onInfo)
          : API.think(p, { moveTime: msg.time, softTime: msg.soft, maxDepth: msg.depth, onInfo: onInfo });
        port.postMessage({ type: 'bestmove', move: moveToUci(res.best) });
      }
    } catch (e) {
      port.postMessage({ type: 'line', line: 'info string error: ' + e.message });
      if (msg.type === 'go') port.postMessage({ type: 'bestmove', move: '0000' });
    }
  });
}

/* UCI thread: always responsive to stop, isready and quit. */
function runUci(threads) {
  var fs = require('fs');
  var readline = require('readline');
  var startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  var pos = new API.Position(), posFen = startFen, posMoves = [];
  var skill = 5, model = null, moveOverhead = 30;
  var searching = false, infinite = false, stopRequested = false, heldMove = null, closing = false;
  var ponderPlan = null, ponderTimer = null;
  var stopSignal = new Int32Array(new SharedArrayBuffer(4));
  var worker = new threads.Worker(__filename, { workerData: { arbiterUciWorker: true, stop: stopSignal.buffer } });
  // The built-in network (arbiter-nnue.json beside this file) is the default
  // evaluation. EvalFile chooses another network, or "classical".
  var builtInFile = require('path').join(__dirname, 'arbiter-nnue.json');
  function useEval(file) {
    var classical = file === '<none>' || file === '' || file === 'classical';
    if (file === 'built-in' && !fs.existsSync(builtInFile)) classical = true;
    var data = classical ? null : JSON.parse(fs.readFileSync(file === 'built-in' ? builtInFile : file, 'utf8'));
    // Validate here so a bad file leaves both threads on the previous model.
    API.loadNetwork(data);
    model = data;
    worker.postMessage({ type: 'model', model: model });
    return classical ? 'classical' : file === 'built-in' ? 'built-in network' : 'loaded ' + file;
  }

  function send(line) { process.stdout.write(line + '\n'); }
  function finish(move) {
    searching = false; heldMove = null; ponderPlan = null;
    if (ponderTimer) { clearTimeout(ponderTimer); ponderTimer = null; }
    send('bestmove ' + move);
    if (closing) shutdown();
  }
  function shutdown() { worker.terminate().then(function () { process.exit(0); }, function () { process.exit(0); }); }

  worker.on('message', function (msg) {
    if (msg.type === 'line') send(msg.line);
    else if (msg.type === 'bestmove') {
      // UCI: after `go infinite`, bestmove waits for `stop` even if the search ended.
      if (infinite && !stopRequested) heldMove = msg.move;
      else finish(msg.move);
    }
  });
  worker.on('error', function (e) { send('info string search thread error: ' + e.message); if (searching) finish('0000'); });

  function stopSearch() {
    if (!searching) return;
    stopRequested = true;
    Atomics.store(stopSignal, 0, 1);
    if (heldMove !== null) finish(heldMove);
  }

  function handle(line) {
    var t = line.trim().split(/\s+/);
    var cmd = t[0];
    if (cmd === 'uci') {
      send('id name Arbiter 3.1');
      send('id author built from scratch, no external engine code');
      send('option name Skill type spin default 5 min 1 max 5');
      send('option name EvalFile type string default built-in');
      send('option name Move Overhead type spin default 30 min 0 max 5000');
      send('uciok');
    }
    else if (cmd === 'isready') send('readyok');
    else if (cmd === 'ucinewgame') { if (!searching) worker.postMessage({ type: 'newgame' }); pos = new API.Position(); posFen = startFen; posMoves = []; }
    else if (cmd === 'setoption') {
      var vi = t.indexOf('value');
      var name = t.slice(2, vi < 0 ? t.length : vi).join(' ');
      if (name === 'Skill' && vi > 0) skill = Math.max(1, Math.min(5, parseInt(t[vi + 1], 10) || 5));
      if (name === 'Move Overhead' && vi > 0) moveOverhead = Math.max(0, Math.min(5000, parseInt(t[vi + 1], 10) || 0));
      if (name === 'EvalFile' && vi > 0) send('info string evaluation ' + useEval(t.slice(vi + 1).join(' ')));
    }
    else if (cmd === 'position') {
      var movesAt = t.indexOf('moves'), fen = startFen;
      if (t[1] === 'fen') fen = t.slice(2, movesAt < 0 ? t.length : movesAt).join(' ');
      else if (t[1] !== 'startpos') return;
      pos = new API.Position(fen); posFen = fen; posMoves = [];
      if (movesAt >= 0) {
        for (var i = movesAt + 1; i < t.length; i++) {
          var m = uciToMove(pos, t[i]);
          if (!m) { send('info string illegal move in position command: ' + t[i]); break; }
          pos.makeMove(m); posMoves.push(t[i]);
        }
      }
    }
    else if (cmd === 'go') {
      if (searching) return;
      var plan = allocateTime(t, pos.side, moveOverhead);
      searching = true; stopRequested = false; heldMove = null;
      infinite = t.indexOf('infinite') >= 0 || t.indexOf('ponder') >= 0;
      // While pondering, search without a limit; ponderhit starts the normal clock.
      ponderPlan = t.indexOf('ponder') >= 0 ? plan : null;
      if (ponderPlan) plan = { time: 2147483647, depth: plan.depth };
      Atomics.store(stopSignal, 0, 0);
      worker.postMessage({ type: 'go', fen: posFen, moves: posMoves.slice(), time: plan.time, soft: plan.soft || 0, depth: plan.depth, skill: skill });
    }
    else if (cmd === 'stop') stopSearch();
    else if (cmd === 'ponderhit') {
      if (!searching) return;
      infinite = false;
      if (heldMove !== null) finish(heldMove);
      else if (ponderPlan && ponderPlan.time < 2147483647) ponderTimer = setTimeout(stopSearch, ponderPlan.soft ? Math.min(ponderPlan.time, ponderPlan.soft * 2) : ponderPlan.time);
      ponderPlan = null;
    }
    else if (cmd === 'quit') { closing = true; if (searching) stopSearch(); else shutdown(); }
    else if (cmd === 'd' || cmd === 'board') send('info string ' + pos.fen());
    else if (cmd === 'eval') send('info string static eval ' + Math.round(API.evaluate(pos)));
  }

  try { useEval('built-in'); } catch (e) { send('info string built-in network not loaded: ' + e.message); }
  var rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', function (line) {
    if (!line.trim()) return;
    try { handle(line); } catch (e) { send('info string error: ' + e.message); }
  });
  rl.on('close', function () {
    // Finish a timed search already requested on piped input; stop an infinite one.
    closing = true;
    if (!searching) shutdown();
    else if (infinite) stopSearch();
  });
}

if (typeof module !== 'undefined' && typeof require === 'function') {
  var workerThreads = null;
  try { workerThreads = require('worker_threads'); } catch (e) { workerThreads = null; }
  if (workerThreads && !workerThreads.isMainThread && workerThreads.workerData && workerThreads.workerData.arbiterUciWorker)
    runSearchWorker(workerThreads);
  else if (require.main === module) runUci(workerThreads);
  module.exports = API;
}
