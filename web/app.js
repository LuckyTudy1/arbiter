/* Arbiter web app: board, games against the bots, training mode with a coach,
 * post-game review, the player rating and settings. Engine searches run in
 * Web Workers through ArbiterEngineClient; this file never blocks on search. */
(function () {
  'use strict';
  var API = self.ChessAPI, C = self.ArbiterCoach, PIECES = self.ArbiterPieces, EC = self.ArbiterEngineClient, ACC = self.ArbiterAccounts;
  var START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  var VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  var MATE = API.MATE;

  /* =========================== utilities =========================== */
  function $(id) { return document.getElementById(id); }
  function h(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') node.className = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'style') node.style.cssText = v;
      else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    });
    (children || []).forEach(function (c) { if (c !== null && c !== undefined && c !== false) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }
  function load(key, fallback) { try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; } }
  function save(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; } }

  /* ============================ accounts ============================ */
  // Rating, games, bot choice and the game in progress are kept per account
  // (web/accounts.js); settings and the engine lab stay per browser.
  function safeStorage() {
    try { var s = self.localStorage; s.getItem('arbiter.probe'); return s; } catch (e) {
      var mem = {};
      return { getItem: function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; },
        setItem: function (k, v) { mem[k] = String(v); }, removeItem: function (k) { delete mem[k]; } };
    }
  }
  var accounts = ACC.create({ storage: safeStorage(), crypto: self.crypto, fetch: self.fetch ? self.fetch.bind(self) : null,
    config: self.ArbiterConfig || {}, urlHash: self.location ? self.location.hash : '' });
  function me() { return accounts.user(); }
  function myName() { var u = me(); return u ? u.username : 'You'; }
  function myInitial() { return myName().charAt(0).toUpperCase(); }
  var syncTimer = null;
  function userSave(name, value) {
    var ok = accounts.save(name, value);
    var u = me();
    if ((name === 'profile' || name === 'games') && u && u.kind === 'cloud') { clearTimeout(syncTimer); syncTimer = setTimeout(syncCloud, 1500); }
    return ok;
  }
  var toastTimer = null;
  function toast(text) {
    var t = $('toast'); t.textContent = text; t.classList.add('on');
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove('on'); }, 2200);
  }
  function idx88(sq) { return (sq >> 4) * 8 + (sq & 7); }
  function sq88(index) { return (index >> 3) * 16 + (index & 7); }
  function algebraic(index) { return 'abcdefgh'[index & 7] + ((index >> 3) + 1); }
  function indexOfAlg(a) { return (a.charCodeAt(1) - 49) * 8 + (a.charCodeAt(0) - 97); }
  function uciOf(m) { return API.sqToAlg(API.mFrom(m)) + API.sqToAlg(API.mTo(m)) + (API.mPromo(m) ? ' pnbrqk'[API.mPromo(m)] : ''); }
  function findMove(pos, uci) { var legal = pos.legalMoves(); for (var i = 0; i < legal.length; i++) if (uciOf(legal[i]) === uci) return legal[i]; return 0; }
  function buildPosition(fen, ucis) { var p = new API.Position(fen); ucis.forEach(function (u) { p.makeMove(findMove(p, u)); }); return p; }
  function sideOf(fen) { return fen.split(' ')[1] === 'b' ? 'b' : 'w'; }
  function other(c) { return c === 'w' ? 'b' : 'w'; }
  function parseBoard(fen) {
    var rows = fen.split(' ')[0].split('/'), map = {};
    for (var r = 0; r < 8; r++) {
      var file = 0, rank = 7 - r;
      for (var i = 0; i < rows[r].length; i++) {
        var ch = rows[r][i];
        if (ch >= '1' && ch <= '8') { file += +ch; continue; }
        map[rank * 8 + file] = (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toLowerCase();
        file++;
      }
    }
    return map;
  }
  function fmtScore(score) {
    if (score === null || score === undefined) return '';
    if (Math.abs(score) > MATE - 200) {
      var n = Math.ceil((MATE - Math.abs(score)) / 2);
      if (n === 0) return score > 0 ? '1-0' : '0-1'; // checkmate on the board
      return (score > 0 ? '' : '-') + 'M' + n;
    }
    return (score > 0 ? '+' : '') + (score / 100).toFixed(score >= 1000 || score <= -1000 ? 1 : 2);
  }
  function whiteScore(score, side) { return side === 'w' ? score : -score; }
  function timeAgo(t) {
    var s = (Date.now() - t) / 1000;
    if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago'; return Math.floor(s / 86400) + 'd ago';
  }
  var ICONS = {
    first: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h2v14H6zm3.5 7L18 5.5v13z"/></svg>',
    prev: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 5.5v13L7 12z"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8.5 5.5v13L17 12z"/></svg>',
    last: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 5h2v14h-2zM6 5.5L14.5 12 6 18.5z"/></svg>',
    flip: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 3l-4 4h3v10h2V7h3zm10 18l4-4h-3V7h-2v10h-3z"/></svg>',
    flag: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 3h2v18H5zm3 1h10l-2 4 2 4H8z"/></svg>',
    undo: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12.5 8c-2.6 0-5 1-6.8 2.6L3 8v8h8l-2.9-2.9A7 7 0 0 1 19.6 16l2.1-.7A9.4 9.4 0 0 0 12.5 8z"/></svg>',
    bulb: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 21h6v-1.5H9zm3-19a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/></svg>',
    half: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 20L20 4l1.4 1.4-16 16zM5 4h5v2H5zm9 14h5v2h-5zM6.5 3h2v5h-2z"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11 4h2v7h7v2h-7v7h-2v-7H4v-2h7z"/></svg>',
    review: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M10 3a7 7 0 0 1 5.6 11.2l5.6 5.6-1.4 1.4-5.6-5.6A7 7 0 1 1 10 3zm0 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10z"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 3h11v13h-2V5H8zM5 7h10v14H5z"/></svg>'
  };

  /* ============================ settings ============================ */
  var settings = Object.assign({ theme: 'green', sound: true, legal: true, coords: true, anim: 'normal', autoQueen: false, depth: 'standard' },
    load('arbiter.settings.v1', {}));
  var ANIM = { off: 0, fast: 90, normal: 160, slow: 260 };
  function applySettings() {
    document.body.setAttribute('data-theme', settings.theme);
    document.body.classList.toggle('no-coords', !settings.coords);
    document.documentElement.style.setProperty('--anim', ANIM[settings.anim] + 'ms');
    save('arbiter.settings.v1', settings);
  }

  /* ============================= sound ============================== */
  var Sound = (function () {
    var ctx = null, noise = null;
    function ac() {
      if (!settings.sound) return null;
      try {
        if (!ctx) {
          ctx = new (self.AudioContext || self.webkitAudioContext)();
          noise = ctx.createBuffer(1, ctx.sampleRate * 0.2, ctx.sampleRate);
          var data = noise.getChannelData(0);
          for (var i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / data.length, 3);
        }
        if (ctx.state === 'suspended') ctx.resume();
      } catch (e) { ctx = null; }
      return ctx;
    }
    // A short filtered noise burst plus a low body tone: a wooden "tock".
    function knock(freq, gain, delay) {
      var a = ac(); if (!a) return;
      var t = a.currentTime + (delay || 0);
      var src = a.createBufferSource(); src.buffer = noise;
      var filter = a.createBiquadFilter(); filter.type = 'bandpass'; filter.frequency.value = freq; filter.Q.value = 1.4;
      var g = a.createGain(); g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
      src.connect(filter); filter.connect(g); g.connect(a.destination); src.start(t); src.stop(t + 0.12);
      var osc = a.createOscillator(); osc.type = 'sine'; osc.frequency.setValueAtTime(freq / 8, t);
      osc.frequency.exponentialRampToValueAtTime(freq / 14, t + 0.08);
      var og = a.createGain(); og.gain.setValueAtTime(gain * 0.5, t); og.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
      osc.connect(og); og.connect(a.destination); osc.start(t); osc.stop(t + 0.12);
    }
    function tone(freq, dur, gain, delay, type) {
      var a = ac(); if (!a) return;
      var t = a.currentTime + (delay || 0), osc = a.createOscillator(), g = a.createGain();
      osc.type = type || 'sine'; osc.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(gain, t + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g); g.connect(a.destination); osc.start(t); osc.stop(t + dur + 0.02);
    }
    return {
      unlock: function () { ac(); },
      move: function () { knock(1900, 0.55); },
      capture: function () { knock(1300, 0.8); knock(2400, 0.35, 0.035); },
      castle: function () { knock(1900, 0.5); knock(1700, 0.45, 0.09); },
      check: function () { knock(1900, 0.5); tone(880, 0.16, 0.08, 0.02, 'triangle'); },
      start: function () { tone(523, 0.18, 0.07); tone(784, 0.28, 0.07, 0.12); },
      end: function () { tone(784, 0.2, 0.07); tone(523, 0.35, 0.07, 0.16); },
      illegal: function () { tone(150, 0.14, 0.09, 0, 'square'); },
      good: function () { tone(988, 0.12, 0.05); tone(1318, 0.2, 0.05, 0.08); },
      bad: function () { tone(330, 0.2, 0.06, 0, 'triangle'); }
    };
  })();

  /* ============================= board ============================== */
  function Board(root) {
    this.root = root;
    this.orientation = 'w';
    this.map = {};
    this.els = {};
    this.selected = -1;
    this.targets = [];
    this.userArrows = []; this.userMarks = {};
    this.engineArrows = [];
    this.highlights = { last: null, check: -1, hint: [] };
    this.interactive = false;
    this.canMove = function () { return false; };
    this.legalFrom = function () { return []; };
    this.onMove = function () {};
    this.build();
  }
  Board.prototype.build = function () {
    var self = this;
    this.root.innerHTML = '';
    this.squaresEl = h('div', { class: 'squares' });
    this.piecesEl = h('div', { class: 'pieces' });
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.setAttribute('class', 'arrows'); this.svg.setAttribute('viewBox', '0 0 8 8');
    this.badgeLayer = h('div', { class: 'pieces' });
    this.root.appendChild(this.squaresEl); this.root.appendChild(this.piecesEl); this.root.appendChild(this.svg); this.root.appendChild(this.badgeLayer);
    this.sqEls = [];
    for (var i = 0; i < 64; i++) {
      var dark = ((i >> 3) + (i & 7)) % 2 === 0;
      this.sqEls[i] = h('div', { class: 'sq' + (dark ? ' d' : ''), 'data-sq': i });
    }
    this.layoutSquares();
    this.root.addEventListener('pointerdown', function (e) { self.down(e); });
    this.root.addEventListener('pointermove', function (e) { self.move(e); });
    this.root.addEventListener('pointerup', function (e) { self.up(e); });
    this.root.addEventListener('pointercancel', function () { self.cancelDrag(); });
    this.root.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  };
  Board.prototype.display = function (index) {
    var rank = index >> 3, file = index & 7;
    return this.orientation === 'w' ? { row: 7 - rank, col: file } : { row: rank, col: 7 - file };
  };
  Board.prototype.layoutSquares = function () {
    var self = this;
    this.squaresEl.innerHTML = '';
    for (var row = 0; row < 8; row++) for (var col = 0; col < 8; col++) {
      var index = this.orientation === 'w' ? (7 - row) * 8 + col : row * 8 + (7 - col);
      var el = this.sqEls[index];
      el.querySelectorAll('.coord').forEach(function (c) { c.remove(); });
      if (col === 0) el.appendChild(h('span', { class: 'coord rank', text: String((index >> 3) + 1) }));
      if (row === 7) el.appendChild(h('span', { class: 'coord file', text: 'abcdefgh'[index & 7] }));
      this.squaresEl.appendChild(el);
    }
    Object.keys(this.els).forEach(function (k) { self.place(self.els[k], +k); });
    this.drawArrows();
  };
  Board.prototype.setOrientation = function (color) {
    if (color === this.orientation) return;
    this.orientation = color;
    this.layoutSquares();
    this.renderBadges();
  };
  Board.prototype.place = function (el, index) {
    var d = this.display(index);
    el.style.transform = 'translate(' + (d.col * 100) + '%,' + (d.row * 100) + '%)';
  };
  Board.prototype.makePiece = function (code, index) {
    var el = h('div', { class: 'piece' });
    el.style.backgroundImage = PIECES.dataUri(code[0], code[1]);
    el.dataset.code = code;
    this.place(el, index);
    this.piecesEl.appendChild(el);
    return el;
  };
  // Show a position. Pieces that moved slide to their new squares; captured
  // pieces fade; new pieces (promotions, jumps in history) appear.
  Board.prototype.setPosition = function (fen, animate) {
    var next = parseBoard(fen), self = this, oldEls = this.els, newEls = {}, unmatchedNew = [], spare = {};
    Object.keys(next).forEach(function (k) {
      if (oldEls[k] && oldEls[k].dataset.code === next[k]) { newEls[k] = oldEls[k]; }
      else unmatchedNew.push(+k);
    });
    Object.keys(oldEls).forEach(function (k) {
      if (newEls[k] === oldEls[k]) return;
      var code = oldEls[k].dataset.code;
      (spare[code] = spare[code] || []).push({ index: +k, el: oldEls[k] });
    });
    unmatchedNew.forEach(function (k) {
      var code = next[k], pool = spare[code], el = null;
      if (pool && pool.length) {
        var best = 0, bestD = 99;
        pool.forEach(function (item, i) {
          var d = Math.abs((item.index >> 3) - (k >> 3)) + Math.abs((item.index & 7) - (k & 7));
          if (d < bestD) { bestD = d; best = i; }
        });
        el = pool.splice(best, 1)[0].el;
        if (!animate) el.style.transition = 'none';
        self.place(el, k);
        if (!animate) { void el.offsetWidth; el.style.transition = ''; }
      } else {
        el = self.makePiece(code, k);
        if (animate) { el.classList.add('fade'); void el.offsetWidth; el.classList.remove('fade'); }
      }
      newEls[k] = el;
    });
    Object.keys(spare).forEach(function (code) {
      spare[code].forEach(function (item) {
        if (animate) { item.el.classList.add('fade'); setTimeout(function () { item.el.remove(); }, 200); } else item.el.remove();
      });
    });
    this.map = next; this.els = newEls;
    this.deselect();
  };
  Board.prototype.setHighlights = function (opts) {
    Object.assign(this.highlights, opts);
    var hl = this.highlights;
    for (var i = 0; i < 64; i++) {
      var c = this.sqEls[i].classList;
      c.toggle('last', !!hl.last && (hl.last[0] === i || hl.last[1] === i));
      c.toggle('check', hl.check === i);
      c.toggle('hint', hl.hint.indexOf(i) >= 0);
      c.toggle('sel', this.selected === i);
      c.toggle('mark', !!this.userMarks[i]);
      var t = null;
      for (var j = 0; j < this.targets.length; j++) if (this.targets[j].to === i) { t = this.targets[j]; break; }
      c.toggle('move', !!t && settings.legal && !this.map[i]);
      c.toggle('capture', !!t && settings.legal && !!this.map[i]);
    }
  };
  Board.prototype.select = function (index) {
    this.selected = index;
    this.targets = index >= 0 ? this.legalFrom(index) : [];
    this.setHighlights({});
  };
  Board.prototype.deselect = function () { if (this.selected >= 0 || this.targets.length) { this.selected = -1; this.targets = []; this.setHighlights({}); } };
  Board.prototype.squareAt = function (e) {
    var r = this.root.getBoundingClientRect();
    var col = Math.floor((e.clientX - r.left) / r.width * 8), row = Math.floor((e.clientY - r.top) / r.height * 8);
    if (col < 0 || col > 7 || row < 0 || row > 7) return -1;
    return this.orientation === 'w' ? (7 - row) * 8 + col : row * 8 + (7 - col);
  };
  Board.prototype.targetTo = function (index) {
    for (var i = 0; i < this.targets.length; i++) if (this.targets[i].to === index) return this.targets[i];
    return null;
  };
  Board.prototype.down = function (e) {
    Sound.unlock();
    var index = this.squareAt(e);
    if (index < 0) return;
    if (e.button === 2) { this.arrowStart = index; return; }
    if (e.button !== 0) return;
    if (this.userArrows.length || Object.keys(this.userMarks).length) { this.userArrows = []; this.userMarks = {}; this.drawArrows(); this.setHighlights({}); }
    if (this.promoEl) return;
    if (this.selected >= 0 && this.targetTo(index)) { this.tryMove(this.selected, index, false); return; }
    if (this.interactive && this.map[index] && this.canMove(index)) {
      var wasSelected = this.selected === index;
      this.select(index);
      this.press = { index: index, x: e.clientX, y: e.clientY, wasSelected: wasSelected, dragging: false, id: e.pointerId };
      try { this.root.setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ }
      e.preventDefault();
    } else this.deselect();
  };
  Board.prototype.move = function (e) {
    var p = this.press;
    if (!p) return;
    if (!p.dragging && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 4) return;
    var el = this.els[p.index];
    if (!el) return;
    var r = this.root.getBoundingClientRect(), size = r.width / 8;
    if (!p.dragging) { p.dragging = true; el.classList.add('dragging'); }
    el.style.transform = 'translate(' + (e.clientX - r.left - size / 2) + 'px,' + (e.clientY - r.top - size / 2) + 'px) scale(1.08)';
    var over = this.squareAt(e);
    if (over !== this.hover) {
      if (this.hover >= 0 && this.sqEls[this.hover]) this.sqEls[this.hover].classList.remove('hover');
      this.hover = over;
      if (over >= 0) this.sqEls[over].classList.add('hover');
    }
  };
  Board.prototype.up = function (e) {
    var index = this.squareAt(e);
    if (e.button === 2 && this.arrowStart !== undefined && this.arrowStart >= 0) {
      if (index >= 0 && index !== this.arrowStart) this.toggleArrow(this.arrowStart, index);
      else if (index >= 0) { if (this.userMarks[index]) delete this.userMarks[index]; else this.userMarks[index] = true; this.setHighlights({}); }
      this.arrowStart = -1;
      return;
    }
    var p = this.press;
    this.press = null;
    if (!p) return;
    if (this.hover >= 0 && this.sqEls[this.hover]) this.sqEls[this.hover].classList.remove('hover');
    this.hover = -1;
    var el = this.els[p.index];
    if (p.dragging) {
      if (el) el.classList.remove('dragging');
      if (index >= 0 && index !== p.index && this.targetTo(index)) { this.tryMove(p.index, index, true); return; }
      if (el) this.place(el, p.index);           // snap back
      if (index >= 0 && index !== p.index) this.deselect();
    } else if (p.wasSelected && index === p.index) this.deselect();
  };
  Board.prototype.cancelDrag = function () {
    var p = this.press; this.press = null;
    if (p && this.els[p.index]) { this.els[p.index].classList.remove('dragging'); this.place(this.els[p.index], p.index); }
  };
  Board.prototype.tryMove = function (from, to, dropped) {
    var self = this, options = this.targets.filter(function (t) { return t.to === to; });
    if (!options.length) return;
    if (options.length > 1) {
      if (settings.autoQueen) { this.finishMove(from, to, 'q', dropped); return; }
      this.askPromotion(from, to, dropped);
      return;
    }
    this.finishMove(from, to, options[0].promo || '', dropped);
  };
  Board.prototype.finishMove = function (from, to, promo, dropped) {
    var el = this.els[from];
    if (dropped && el) {
      // The dragged piece is already over its square: place it without sliding.
      el.style.transition = 'none'; this.place(el, to); void el.offsetWidth; el.style.transition = '';
    }
    this.deselect();
    this.onMove(algebraic(from) + algebraic(to) + promo, dropped);
  };
  Board.prototype.askPromotion = function (from, to, dropped) {
    var self = this, color = this.map[from][0], d = this.display(to), top = d.row === 0;
    if (dropped && this.els[from]) { this.els[from].style.transition = 'none'; this.place(this.els[from], to); }
    var box = h('div', { class: 'promo', style: 'left:' + (d.col * 12.5) + '%;' + (top ? 'top:0' : 'bottom:0') });
    var order = ['q', 'n', 'r', 'b'];
    if (!top) order.reverse();
    var cancel = h('button', { class: 'x', text: '×', 'aria-label': 'Cancel promotion', onclick: function (e) { e.stopPropagation(); close(); if (self.els[from]) self.place(self.els[from], from); } });
    if (!top) box.appendChild(cancel);
    order.forEach(function (t) {
      var b = h('button', { 'aria-label': 'Promote to ' + { q: 'queen', n: 'knight', r: 'rook', b: 'bishop' }[t], onclick: function (e) { e.stopPropagation(); close(); self.finishMove(from, to, t, true); } });
      b.style.backgroundImage = PIECES.dataUri(color, t);
      box.appendChild(b);
    });
    if (top) box.appendChild(cancel);
    box.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    function close() { box.remove(); self.promoEl = null; }
    this.promoEl = box;
    this.root.appendChild(box);
  };
  Board.prototype.toggleArrow = function (a, b) {
    for (var i = 0; i < this.userArrows.length; i++)
      if (this.userArrows[i].from === a && this.userArrows[i].to === b) { this.userArrows.splice(i, 1); this.drawArrows(); return; }
    this.userArrows.push({ from: a, to: b, color: 'rgba(255,170,0,.8)' });
    this.drawArrows();
  };
  Board.prototype.setEngineArrows = function (arrows) { this.engineArrows = arrows || []; this.drawArrows(); };
  Board.prototype.drawArrows = function () {
    var self = this, svg = this.svg, ns = 'http://www.w3.org/2000/svg';
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    this.engineArrows.concat(this.userArrows).forEach(function (a) {
      var f = self.display(a.from), t = self.display(a.to);
      var x1 = f.col + 0.5, y1 = f.row + 0.5, x2 = t.col + 0.5, y2 = t.row + 0.5;
      var dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy), ux = dx / len, uy = dy / len;
      var head = 0.42, width = 0.16, startOff = 0.18;
      var sx = x1 + ux * startOff, sy = y1 + uy * startOff, ex = x2 - ux * head, ey = y2 - uy * head;
      var px = -uy, py = ux;
      var d = 'M' + (sx + px * width / 2) + ' ' + (sy + py * width / 2) + 'L' + (ex + px * width / 2) + ' ' + (ey + py * width / 2) +
        'L' + (ex + px * 0.22) + ' ' + (ey + py * 0.22) + 'L' + (x2 - ux * 0.08) + ' ' + (y2 - uy * 0.08) +
        'L' + (ex - px * 0.22) + ' ' + (ey - py * 0.22) + 'L' + (ex - px * width / 2) + ' ' + (ey - py * width / 2) +
        'L' + (sx - px * width / 2) + ' ' + (sy - py * width / 2) + 'Z';
      var path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d); path.setAttribute('fill', a.color); path.setAttribute('opacity', a.opacity || 0.9);
      svg.appendChild(path);
    });
  };
  Board.prototype.setBadge = function (index, cls) { this.badge = index >= 0 && cls ? { index: index, cls: cls } : null; this.renderBadges(); };
  Board.prototype.renderBadges = function () {
    this.badgeLayer.innerHTML = '';
    if (!this.badge) return;
    var d = this.display(this.badge.index), info = C.CLASSES[this.badge.cls];
    this.badgeLayer.appendChild(h('div', { class: 'badge', text: info.symbol,
      style: 'left:' + ((d.col + 1) * 12.5) + '%;top:' + (d.row * 12.5) + '%;background:' + info.color }));
  };

  /* ============================ engines ============================= */
  function makeEngine(ttBits) {
    return new EC.EngineClient({
      coreSource: ChessCore.toString(), ttBits: ttBits, Worker: self.Worker, localApi: API,
      createUrl: function (src) { return URL.createObjectURL(new Blob([src], { type: 'text/javascript' })); },
      revokeUrl: function (u) { URL.revokeObjectURL(u); },
      setTimeout: function (fn, ms) { return setTimeout(fn, ms); }, clearTimeout: function (t) { clearTimeout(t); },
      onFallback: function () { toast('Engine running on the main thread'); }
    });
  }
  var botEngine = makeEngine(20), analysisEngine = makeEngine(20), liveEngine = makeEngine(21);
  // Analysis jobs run one at a time in order; each job checks it is still wanted.
  var analysisChain = Promise.resolve();
  function analyse(request, isWanted) {
    var job = analysisChain.then(function () {
      if (isWanted && !isWanted()) return null;
      return analysisEngine.search(request);
    });
    analysisChain = job.catch(function () { return null; });
    return job;
  }
  // The neural network: the built-in one (arbiter-nnue.json, embedded by
  // tools/sync-browser.js as self.ArbiterNet) or one trained
  // in the Lab. Analysis, review, hints and the full-strength Arbiter bot use
  // it; the other bots keep the classical evaluation their ratings were set
  // with. The Arbiter bot's rating follows the network's estimated rating.
  var currentNet = null;
  function setNetwork(model, rating) {
    try { API.loadNetwork(model || null); } catch (e) { model = null; API.loadNetwork(null); }
    currentNet = model || null;
    analysisEngine.setModel(currentNet);
    liveEngine.setModel(currentNet);
    var top = C.botById('arbiter');
    if (top && typeof rating === 'number' && isFinite(rating)) top.rating = Math.round(rating / 25) * 25;
    if (typeof renderPanel === 'function' && currentView === 'play' && !game) renderPanel();
  }
  function botModel(bot) { return bot && bot.id === 'arbiter' ? currentNet : null; }
  self.ArbiterUI = { setNetwork: setNetwork };
  if (self.ArbiterNet) setNetwork(self.ArbiterNet, self.ArbiterNet.metadata && self.ArbiterNet.metadata.rating);

  /* ============================== state ============================== */
  var board = new Board($('board'));
  var profile = null, savedGames = [], setup = null;
  function loadUserData() {
    profile = accounts.load('profile', null);
    if (!C.validProfile(profile)) profile = C.newProfile();
    savedGames = accounts.load('games', []);
    if (!Array.isArray(savedGames)) savedGames = [];
    setup = Object.assign({ bot: null, color: 'w', tc: 'none', mode: 'rated' }, accounts.load('setup', {}));
    if (!C.botById(setup.bot)) {
      var closest = C.BOTS[0];
      C.BOTS.forEach(function (b) { if (Math.abs(b.rating - profile.rating) < Math.abs(closest.rating - profile.rating)) closest = b; });
      setup.bot = closest.id;
    }
  }
  loadUserData();
  var game = null;      // the game on the board
  var live = null;      // Position with full history for the game's latest ply
  var view = 0;         // ply shown on the board
  var currentView = 'play';
  var clockTimer = null;
  var botTimer = null;
  var reviewRun = 0;
  var reviewTab = 'summary';

  function newGameRecord(opts) {
    return {
      id: 'g' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36),
      date: Date.now(), mode: opts.mode, bot: opts.bot || null, human: opts.human || 'w', startFen: opts.startFen || START_FEN,
      moves: [], sans: [], fens: [opts.startFen || START_FEN], result: null, reason: null, tc: opts.tc || 'none',
      clock: null, ratingDelta: null, ratingAfter: null, takebacks: 0, hints: 0, evals: {}, coach: {}, review: null,
      white: opts.white || null, black: opts.black || null, whiteElo: opts.whiteElo || null, blackElo: opts.blackElo || null
    };
  }
  function botOf(g) { return g && g.bot ? C.botById(g.bot) : null; }
  function humanTurn() {
    if (!game || game.result) return false;
    if (game.mode === 'analysis') return true;
    if (game.mode === 'review') return false;
    return sideOf(game.fens[game.fens.length - 1]) === game.human;
  }

  /* =========================== players ============================ */
  function playerInfo(color) {
    var g = game, bot = botOf(g);
    if (!g) {
      var preview = C.botById(setup.bot);
      if (color === board.orientation) return { name: myName(), rating: profile.rating + (profile.games < 10 ? '?' : ''), color: '#7DB34E', initial: myInitial() };
      return { name: preview.name, rating: preview.rating, color: preview.color, initial: preview.name[0] };
    }
    if (g && (g.mode === 'rated' || g.mode === 'training') && bot) {
      if (color === g.human) return { name: myName(), rating: profile.rating + (profile.games < 10 ? '?' : ''), color: '#7DB34E', initial: myInitial() };
      return { name: bot.name, rating: bot.rating, color: bot.color, initial: bot.name[0] };
    }
    var tagName = g && (color === 'w' ? g.white : g.black);
    return { name: tagName || (color === 'w' ? 'White' : 'Black'), rating: '', color: color === 'w' ? '#F0F0EE' : '#55524E', initial: (tagName || (color === 'w' ? 'W' : 'B'))[0] };
  }
  function renderPlayers() {
    var bottomColor = board.orientation, topColor = other(bottomColor);
    [['playerTop', topColor], ['playerBottom', bottomColor]].forEach(function (pair) {
      var el = $(pair[0]), color = pair[1], info = playerInfo(color);
      var av = el.querySelector('.avatar');
      av.textContent = info.initial; av.style.background = info.color; av.style.color = color === 'b' && !botOf(game) ? '#fff' : '#15171A';
      el.querySelector('.name').innerHTML = '';
      el.querySelector('.name').appendChild(document.createTextNode(info.name));
      if (info.rating !== '') el.querySelector('.name').appendChild(h('span', { class: 'rt', text: '(' + info.rating + ')' }));
      el.dataset.color = color;
    });
    renderCaptured();
    renderClocks();
  }
  function renderCaptured() {
    function tally(fen) {
      var map = parseBoard(fen), out = { w: {}, b: {} };
      Object.keys(map).forEach(function (k) { var c = map[k]; out[c[0]][c[1]] = (out[c[0]][c[1]] || 0) + 1; });
      return out;
    }
    // Captures are counted from the game's own starting position.
    var counts = tally(game ? game.fens[view] : START_FEN), initial = tally(game ? game.startFen : START_FEN), material = { w: 0, b: 0 };
    ['w', 'b'].forEach(function (c) { Object.keys(counts[c]).forEach(function (t) { material[c] += VALUES[t] * counts[c][t]; }); });
    ['playerTop', 'playerBottom'].forEach(function (id) {
      var el = $(id), color = el.dataset.color, opp = other(color), host = el.querySelector('.captured');
      host.innerHTML = '';
      var last = null, promoted = 0;
      // A promoted pawn was not captured: discount pieces beyond the starting count.
      ['n', 'b', 'r', 'q'].forEach(function (t) { promoted += Math.max(0, (counts[opp][t] || 0) - (initial[opp][t] || 0)); });
      ['p', 'b', 'n', 'r', 'q'].forEach(function (t) {
        var missing = Math.max(0, (initial[opp][t] || 0) - (counts[opp][t] || 0) - (t === 'p' ? promoted : 0));
        for (var i = 0; i < missing; i++) {
          var icon = h('i', { class: last && last !== t ? 'gap' : '' });
          icon.style.backgroundImage = PIECES.dataUri(opp, t);
          host.appendChild(icon); last = t;
        }
      });
      var adv = material[color] - material[opp];
      if (adv > 0) host.appendChild(h('b', { text: '+' + adv }));
    });
  }

  /* ============================= clocks ============================ */
  function startClock(g) {
    var tc = null;
    C.TIME_CONTROLS.forEach(function (t) { if (t.id === g.tc) tc = t; });
    if (!tc || !tc.base) { g.clock = null; return; }
    g.clock = { w: tc.base * 1000, b: tc.base * 1000, inc: tc.inc * 1000, running: null, since: 0 };
  }
  function clockAfterMove(color) {
    var ck = game.clock;
    if (!ck) return;
    var now = Date.now();
    // Clocks start once both sides have made a move.
    if (ck.running === color && game.moves.length > 2) ck[color] -= now - ck.since;
    if (ck.running === color && game.moves.length > 2) ck[color] += ck.inc;
    ck.running = game.result ? null : other(color);
    ck.since = now;
  }
  function remaining(color) {
    var ck = game && game.clock;
    if (!ck) return 0;
    var t = ck[color];
    if (ck.running === color && game.moves.length >= 2) t -= Date.now() - ck.since;
    return t;
  }
  function renderClocks() {
    ['playerTop', 'playerBottom'].forEach(function (id) {
      var el = $(id), clock = el.querySelector('.clock'), color = el.dataset.color;
      if (!game || !game.clock) { clock.hidden = true; return; }
      clock.hidden = false;
      var t = remaining(color);
      clock.textContent = C.formatClock(t);
      clock.classList.toggle('on', game.clock.running === color && !game.result);
      clock.classList.toggle('low', t < 20000);
    });
  }
  function tick() {
    if (!game || !game.clock || game.result) return;
    renderClocks();
    var running = game.clock.running;
    if (running && game.moves.length >= 2 && remaining(running) <= 0) {
      game.clock[running] = 0;
      var winner = other(running), canWin = hasMatingMaterial(winner);
      finish(canWin ? (winner === 'w' ? '1-0' : '0-1') : '1/2-1/2', canWin ? 'on time' : 'timeout vs insufficient material');
    }
  }
  function hasMatingMaterial(color) {
    var map = parseBoard(game.fens[game.fens.length - 1]), minors = 0;
    for (var k in map) {
      if (map[k][0] !== color) continue;
      var t = map[k][1];
      if (t === 'p' || t === 'r' || t === 'q') return true;
      if (t === 'n' || t === 'b') minors++;
    }
    return minors >= 2;
  }

  /* ============================ game flow =========================== */
  function startGame(opts) {
    stopEngines();
    game = newGameRecord(opts);
    live = new API.Position(game.startFen);
    view = 0;
    startClock(game);
    if (game.clock) game.clock.running = sideOf(game.startFen);
    botEngine.newGame();
    board.setOrientation(game.mode === 'analysis' || game.mode === 'review' ? sideOf(game.startFen) === 'w' ? 'w' : 'b' : game.human);
    board.userArrows = []; board.userMarks = {};
    board.setEngineArrows([]); board.setBadge(-1);
    showPly(0, false);
    renderPlayers();
    persistCurrent();
    if (game.mode === 'rated' || game.mode === 'training') Sound.start();
    setView('play');
    boardToTop();
    clearInterval(clockTimer);
    if (game.clock) clockTimer = setInterval(tick, 100);
    afterTurnChange();
  }

  function afterTurnChange() {
    updateInteractivity();
    if (!game || game.result) return;
    if (game.mode === 'rated' || game.mode === 'training') {
      if (!humanTurn()) scheduleBotMove();
      else if (game.mode === 'training') coachPrepare();
    }
    if (game.mode === 'analysis') analysePly(view);
  }

  function updateInteractivity() {
    var latest = game ? game.moves.length : 0;
    board.interactive = !!game && !game.result && (game.mode === 'analysis' || (humanTurn() && view === latest));
    board.root.classList.toggle('interactive', board.interactive);
    var p = game && game.mode === 'analysis' ? buildPosition(game.startFen, game.moves.slice(0, view)) : live;
    board.canMove = function (index) {
      if (!p) return false;
      var code = board.map[index];
      return !!code && code[0] === sideOf(p.fen());
    };
    board.legalFrom = function (index) {
      if (!p) return [];
      return p.legalMoves().filter(function (m) { return idx88(API.mFrom(m)) === index; }).map(function (m) {
        return { to: idx88(API.mTo(m)), promo: API.mPromo(m) ? ' pnbrqk'[API.mPromo(m)] : '' };
      });
    };
  }

  board.onMove = function (uci, dropped) {
    if (!game || game.result) return;
    if (game.mode === 'analysis' && view < game.moves.length) {
      // Playing from an earlier position replaces the moves after it.
      game.moves = game.moves.slice(0, view); game.sans = game.sans.slice(0, view); game.fens = game.fens.slice(0, view + 1);
      Object.keys(game.evals).forEach(function (k) { if (+k > view) delete game.evals[k]; });
      live = buildPosition(game.startFen, game.moves);
    }
    if (!findMove(live, uci)) { Sound.illegal(); return; }
    playMove(uci, !dropped, 'human');
  };

  function playMove(uci, animate, by) {
    var m = findMove(live, uci);
    if (!m) return false;
    var mover = sideOf(game.fens[game.fens.length - 1]);
    var san = API.toSAN(live, m), capture = API.mCap(m) || API.mEp(m), castle = API.mCastle(m);
    live.makeMove(m);
    game.moves.push(uci); game.sans.push(san); game.fens.push(live.fen());
    clockAfterMove(mover);
    var status = API.gameStatus(live);
    if (status.over) Sound.end();
    else if (live.inCheck(live.side)) Sound.check();
    else if (capture) Sound.capture();
    else if (castle) Sound.castle();
    else Sound.move();
    board.setEngineArrows([]); board.setBadge(-1);
    showPly(game.moves.length, animate);
    refreshPanel();
    if (status.over) { finish(status.result, status.reason); return true; }
    persistCurrent();
    if (by === 'human' && game.mode === 'training') coachJudge(game.moves.length - 1);
    afterTurnChange();
    return true;
  }

  function scheduleBotMove() {
    var bot = botOf(game), g = game;
    if (!bot || botEngine.busy()) return;
    setThinking(true);
    var cfg = Object.assign({}, bot.cfg);
    if (botEngine.model !== botModel(bot)) botEngine.setModel(botModel(bot));
    if (g.clock) cfg.time = C.engineBudget(remaining(other(g.human)), g.clock.inc / 1000, bot.cfg.time);
    var started = Date.now(), minDelay = g.clock ? 120 : 350 + Math.random() * 450;
    botEngine.search({ fen: g.startFen, moves: g.moves.slice(), cfg: cfg }).then(function (res) {
      if (game !== g || g.result) return;
      g.lastBotScore = res.book ? 0 : res.score;
      var wait = Math.max(0, minDelay - (Date.now() - started));
      botTimer = setTimeout(function () {
        if (game !== g || g.result) return;
        setThinking(false);
        if (!res.best) return;
        // A bot move arrives while browsing history: jump back to the game.
        playMove(res.best, true, 'bot');
      }, wait);
    }, function (error) { if (game === g) { setThinking(false); toast('Engine error: ' + error.message); } });
  }
  function setThinking(on) {
    ['playerTop', 'playerBottom'].forEach(function (id) {
      var el = $(id);
      el.classList.toggle('busy', on && game && el.dataset.color !== game.human);
    });
  }
  function stopEngines() {
    clearTimeout(botTimer);
    botEngine.cancel();
    analysisEngine.cancel();
    liveEngine.cancel(); liveRun++;
    analysisChain = Promise.resolve();
    reviewRun++;
    setThinking(false);
  }

  function finish(result, reason) {
    if (!game || game.result) return;
    game.result = result; game.reason = reason;
    clearInterval(clockTimer);
    if (game.clock) game.clock.running = null;
    clearTimeout(botTimer);
    botEngine.cancel();
    setThinking(false);
    var bot = botOf(game), aborted = reason === 'aborted';
    if (game.mode === 'rated' && bot && !aborted && result !== '*') {
      var score = result === '1/2-1/2' ? 0.5 : (result === '1-0') === (game.human === 'w') ? 1 : 0;
      var outcome = C.applyResult(profile, bot, score, Date.now());
      profile = outcome.profile;
      game.ratingDelta = outcome.delta; game.ratingAfter = profile.rating;
      userSave('profile', profile);
      renderRatingChip();
      renderPlayers();
    }
    renderClocks();
    updateInteractivity();
    renderMoveList();
    if (!aborted && game.moves.length) storeGame(game);
    userSave('current', null);
    if (game.mode === 'rated' || game.mode === 'training') setTimeout(function () { showResultModal(); }, 350);
    else renderPanel();
  }

  function resign() {
    if (!game || game.result) return;
    if (game.moves.length < 2 && game.mode === 'rated') { finish('*', 'aborted'); toast('Game aborted'); setView('play'); return; }
    confirmDialog('Resign this game?', 'Resign', function () { finish(game.human === 'w' ? '0-1' : '1-0', 'resignation'); });
  }
  function offerDraw() {
    if (!game || game.result) return;
    var score = game.lastBotScore === undefined ? 100 : game.lastBotScore;
    if (game.moves.length >= 40 && score <= 30) finish('1/2-1/2', 'agreement');
    else toast(botOf(game).name + ' declines the draw');
  }
  function takeback() {
    if (!game || game.result || game.mode === 'rated' || !game.moves.length) return;
    clearTimeout(botTimer); botEngine.cancel(); setThinking(false);
    var count = 0;
    if (game.mode === 'analysis') count = 1;
    else {
      // Undo back to the human's previous turn.
      var n = game.moves.length;
      count = sideOf(game.fens[n]) === game.human ? 2 : 1;
      if (count > n) count = n;
    }
    for (var i = 0; i < count; i++) {
      game.moves.pop(); game.sans.pop(); game.fens.pop();
      delete game.coach[game.moves.length];
    }
    game.takebacks++;
    live = buildPosition(game.startFen, game.moves);
    board.setEngineArrows([]); board.setBadge(-1);
    game.feedback = null;
    showPly(game.moves.length, true);
    refreshPanel();
    persistCurrent();
    afterTurnChange();
  }

  /* ========================= training coach ========================= */
  function evalAt(g, ply, time, stillWanted) {
    // Cached analysis of the position after `ply` moves (side-to-move score).
    if (g.evals[ply] && g.evals[ply].time >= time) return Promise.resolve(g.evals[ply]);
    var fenAfter = g.fens[ply];
    return analyse({ fen: g.startFen, moves: g.moves.slice(0, ply), depth: 30, time: time },
      function () { return game === g && g.fens[ply] === fenAfter && (!stillWanted || stillWanted()); })
      .then(function (res) {
        if (!res || game !== g || g.fens[ply] !== fenAfter) return null;
        var entry = { score: res.score, best: res.best, list: res.list, pv: res.pv, depth: res.depth, time: time };
        g.evals[ply] = entry;
        return entry;
      });
  }
  function coachPrepare() {
    var g = game, ply = g.moves.length;
    evalAt(g, ply, 700).then(function (e) {
      if (!e || game !== g) return;
      if (view === g.moves.length && ply === view) setEvalBar(whiteScore(e.score, sideOf(g.fens[ply])));
    });
  }
  // Score of the best move other than the one played at `ply` (cached).
  function secondAt(g, ply, time) {
    g.seconds = g.seconds || {};
    var uci = g.moves[ply], fen = g.fens[ply];
    var hit = g.seconds[ply];
    if (hit && hit.uci === uci && hit.fen === fen) return Promise.resolve(hit);
    return analyse({ fen: g.startFen, moves: g.moves.slice(0, ply), depth: 30, time: time, exclude: [uci] },
      function () { return game === g && g.moves[ply] === uci; })
      .then(function (res) {
        if (!res || game !== g || g.moves[ply] !== uci) return null;
        return (g.seconds[ply] = { score: res.score, best: res.best, uci: uci, fen: fen });
      });
  }
  function coachJudge(ply) {
    var g = game, uci = g.moves[ply];
    Promise.all([evalAt(g, ply, 700), evalAt(g, ply + 1, 700)]).then(function (pair) {
      var before = pair[0], after = pair[1];
      if (!before || !after || game !== g || g.moves[ply] !== uci) return null;
      var second = needsSecond(g, ply, before) ? secondAt(g, ply, 500) : Promise.resolve(null);
      return second.then(function (alt) { return [before, after, alt]; });
    }).then(function (triple) {
      if (!triple) return;
      var before = triple[0], after = triple[1];
      if (game !== g || g.moves[ply] !== uci) return;
      var verdict = judgeMove(g, ply, before, after, triple[2], g.coach[ply - 1]);
      g.coach[ply] = verdict;
      if (view === ply + 1) { board.setBadge(indexOfAlg(uci.slice(2, 4)), verdict.cls); setEvalBar(whiteScore(after.score, sideOf(g.fens[ply + 1]))); }
      g.feedback = { ply: ply, verdict: verdict };
      if (verdict.cls === 'blunder' || verdict.cls === 'mistake' || verdict.cls === 'miss') Sound.bad();
      else if (verdict.cls === 'brilliant' || verdict.cls === 'great') Sound.good();
      renderPanel();
      persistCurrent();
    });
  }
  // Each side's rating, for the expected-points curve: the player's rating
  // when the game was played, the bot's, or an imported game's Elo tags.
  function sideRatings(g) {
    var out = { w: null, b: null }, bot = botOf(g);
    if (bot && (g.mode === 'rated' || g.mode === 'training')) {
      var mine = g.mode === 'rated' && typeof g.ratingAfter === 'number' && typeof g.ratingDelta === 'number' ? g.ratingAfter - g.ratingDelta : profile.rating;
      out[g.human] = mine; out[other(g.human)] = bot.rating;
    } else if (g.mode === 'imported') { out.w = g.whiteElo || null; out.b = g.blackElo || null; }
    else { out.w = profile.rating; out.b = profile.rating; }
    return out;
  }
  // Material the opponent can win straight after move m, less what m captured.
  // At least SACRIFICE (an exchange or more, and never just pawns) counts as a
  // piece sacrifice.
  var SACRIFICE = 150, PIECE_VALUE = [0, 100, 320, 330, 500, 900, 0];
  function sacrificeValue(p, m) {
    var captured = API.mEp(m) ? 100 : API.mCap(m) ? PIECE_VALUE[API.mCap(m) & 7] : 0;
    if (API.mPromo(m)) return 0;
    p.makeMove(m);
    var most = 0;
    p.legalMoves().forEach(function (c) {
      var target = API.mCap(c) & 7;
      if (API.mEp(c) || target < 2 || target > 5) return;
      var gain = API.see(p, c);
      if (gain > most) most = gain;
    });
    p.unmakeMove();
    return most - captured;
  }
  function givesMate(p, m) {
    p.makeMove(m);
    var mate = p.inCheck(p.side) && !p.legalMoves().length;
    p.unmakeMove();
    return mate;
  }
  function isBookMove(p, uci, ply) { return ply < 24 && API.bookMoves(p).some(function (b) { return uciOf(b) === uci; }); }
  // Great and brilliant need the best alternative's exact score, from a
  // search that leaves the played move out. Only the best move or a sacrifice
  // can be either, so only those are searched again.
  function needsSecond(g, ply, before) {
    var p = buildPosition(g.startFen, g.moves.slice(0, ply)), uci = g.moves[ply], m = findMove(p, uci);
    if (!m || !before || p.legalMoves().length < 2 || isBookMove(p, uci, ply) || givesMate(p, m)) return false;
    return before.best === uci || sacrificeValue(p, m) >= SACRIFICE;
  }
  // Classify the move from position `ply` using analyses before and after it,
  // and of the best other move (`second`, optional). `prev` is the verdict on
  // the opponent's move before it.
  function judgeMove(g, ply, before, after, second, prev) {
    var p = buildPosition(g.startFen, g.moves.slice(0, ply)), uci = g.moves[ply], m = findMove(p, uci);
    var mover = p.side === API.WHITE ? 'w' : 'b';
    var legalCount = p.legalMoves().length;
    var book = isBookMove(p, uci, ply);
    var sacrifice = sacrificeValue(p, m) >= SACRIFICE;
    var playedScore = -after.score;
    var secondScore = second && typeof second.score === 'number' ? second.score : null;
    var verdict = C.classifyMove({ bestScore: before.score, playedScore: playedScore, isBest: before.best === uci, secondScore: secondScore,
      legalCount: legalCount, rating: sideRatings(g)[mover], book: book, sacrifice: sacrifice, mates: givesMate(p, m),
      opponentErred: !!prev && (prev.cls === 'mistake' || prev.cls === 'blunder' || prev.cls === 'miss') });
    var bestSan = null;
    if (before.best) { var bm = findMove(p, before.best); if (bm) bestSan = API.toSAN(p, bm); }
    return { cls: verdict.cls, accuracy: verdict.accuracy, drop: verdict.drop, loss: verdict.loss, san: g.sans[ply], best: before.best, bestSan: bestSan,
      before: whiteScore(before.score, mover), after: whiteScore(playedScore, mover), color: mover };
  }
  function showHint() {
    if (!game || game.result || game.mode !== 'training' || !humanTurn()) return;
    var g = game, ply = g.moves.length;
    toast('Thinking about a hint…');
    evalAt(g, ply, 700).then(function (e) {
      if (!e || game !== g || g.moves.length !== ply || !e.best) return;
      g.hints++;
      var from = indexOfAlg(e.best.slice(0, 2)), to = indexOfAlg(e.best.slice(2, 4));
      board.setHighlights({ hint: [from] });
      setTimeout(function () { if (game === g && g.moves.length === ply) { board.setHighlights({ hint: [] }); board.setEngineArrows([{ from: from, to: to, color: 'rgba(91,170,255,.85)' }]); } }, 900);
    });
  }

  /* =========================== analysis mode ========================= */
  // The analysis board keeps searching the position on view for LIVE_TIME,
  // showing each deeper result as it arrives, like an infinite analysis. It
  // has its own engine, so moving to another position stops it at once.
  var LIVE_TIME = 20000, liveRun = 0, liveJob = null, livePartial = new WeakMap();
  function showAnalysis(g, ply, e) {
    var side = sideOf(g.fens[ply]);
    setEvalBar(whiteScore(e.score, side));
    var p = buildPosition(g.startFen, g.moves.slice(0, ply)), sans = [];
    (e.pv || []).slice(0, 8).forEach(function (u) { var m = findMove(p, u); if (m) { sans.push(API.toSAN(p, m)); p.makeMove(m); } });
    renderEngineLine(fmtScore(whiteScore(e.score, side)) + '|' + sans.join(' ') + '|' + e.depth);
    var best = e.best || (e.pv && e.pv[0]);
    if (best) board.setEngineArrows([{ from: indexOfAlg(best.slice(0, 2)), to: indexOfAlg(best.slice(2, 4)), color: 'rgba(129,182,76,.85)' }]);
  }
  function analysePly(ply) {
    var g = game;
    if (!g || g.mode !== 'analysis') return;
    // Already analysing this position (a move both changes the turn and the view).
    if (liveJob && liveJob.g === g && liveJob.ply === ply && liveJob.fen === g.fens[ply] && liveJob.run === liveRun && liveEngine.busy()) return;
    var run = ++liveRun, fen = g.fens[ply], cached = g.evals[ply];
    if (liveEngine.busy()) liveEngine.cancel();
    liveJob = { g: g, ply: ply, fen: fen, run: run };
    // The deepest line found so far, from a finished search or an
    // interrupted one, is shown until the new search goes deeper.
    var partials = livePartial.get(g) || {};
    livePartial.set(g, partials);
    var partial = partials[ply] && partials[ply].fen === fen ? partials[ply] : null;
    if (partial && (!cached || partial.depth > cached.depth)) cached = partial;
    if (cached) showAnalysis(g, ply, cached); else renderEngineLine('…');
    if (cached && cached.time >= LIVE_TIME) return;
    var shownDepth = cached ? cached.depth : 0;
    function wanted() { return run === liveRun && game === g && view === ply && g.fens[ply] === fen; }
    liveEngine.search({ fen: g.startFen, moves: g.moves.slice(0, ply), depth: 64, time: LIVE_TIME }, function (info) {
      if (!wanted() || info.depth < shownDepth || !info.pv || !info.pv.length) return;
      shownDepth = info.depth;
      partials[ply] = { fen: fen, score: info.score, pv: info.pv, depth: info.depth, time: 0 };
      showAnalysis(g, ply, partials[ply]);
    }).then(function (res) {
      if (game !== g || g.fens[ply] !== fen) return;
      var entry = { score: res.score, best: res.best, list: res.list, pv: res.pv, depth: res.depth, time: LIVE_TIME };
      if (!g.evals[ply] || entry.depth >= g.evals[ply].depth) g.evals[ply] = entry;
      delete partials[ply];
      if (wanted()) showAnalysis(g, ply, g.evals[ply]);
    });
  }
  var lastEngineLine = '…';
  function renderEngineLine(text) {
    lastEngineLine = text;
    document.querySelectorAll('.engine-line').forEach(function (el) {
      if (text === '…') { el.innerHTML = '<b>…</b>analysing'; return; }
      var parts = text.split('|');
      el.innerHTML = '';
      el.appendChild(h('b', { text: parts[0] }));
      el.appendChild(document.createTextNode(parts[1] + '  '));
      el.appendChild(h('span', { style: 'opacity:.6', text: 'depth ' + parts[2] }));
    });
  }

  /* ====================== note under the board ===================== */
  // Phones and tablets show the review comment, coach feedback or engine line
  // directly under the board (CSS hides this on desktop, where the panel has it).
  function updateNote() {
    var note = $('boardNote'), g = game, content = null;
    if (!note) return;
    if (g && currentView === 'review' && reviewTab === 'moves' && g.review && g.review.complete) {
      content = h('div', { class: 'comment' });
      fillComment(content);
    } else if (g && currentView === 'play' && g.mode === 'training') {
      var verdict = null;
      if (view === g.moves.length && g.feedback && g.feedback.ply >= g.moves.length - 2) verdict = g.feedback.verdict;
      else if (view > 0 && g.coach[view - 1]) verdict = g.coach[view - 1];
      content = verdict ? coachBox(verdict) : h('div', { class: 'note-hint', text: humanTurn() ? 'Your move. Tap Hint if you are stuck.' : botOf(g).name + ' is thinking…' });
    } else if (g && currentView === 'play' && g.mode === 'analysis' && !g.result) {
      content = h('div', { class: 'engine-line' });
    }
    note.innerHTML = '';
    note.hidden = !content;
    if (content) note.appendChild(content);
    if (content && content.className === 'engine-line') renderEngineLine(lastEngineLine);
  }

  /* ============================ eval bar ============================ */
  function setEvalBar(scoreWhite) {
    var bar = $('evalbar');
    var visible = game && (game.mode === 'training' || game.mode === 'analysis' || game.mode === 'review' || (game.result && game.review));
    bar.classList.toggle('off', !visible);
    if (scoreWhite === undefined || scoreWhite === null) return;
    var pct = C.winPercent(scoreWhite);
    if (Math.abs(scoreWhite) > MATE - 200) pct = scoreWhite > 0 ? 100 : 0;
    pct = Math.max(3, Math.min(97, pct));
    bar.classList.toggle('flip', board.orientation === 'b');
    bar.querySelector('.fill').style.height = pct + '%';
    var label = fmtScore(scoreWhite).replace('+', ''), whiteAhead = scoreWhite >= 0;
    var bottomIsWhite = board.orientation === 'w';
    bar.querySelector('.num.bottom').textContent = whiteAhead === bottomIsWhite ? label : '';
    bar.querySelector('.num.top').textContent = whiteAhead !== bottomIsWhite ? label : '';
    bar.querySelector('.num.bottom').style.color = bottomIsWhite ? '#403D39' : '#F3F3F1';
    bar.querySelector('.num.top').style.color = bottomIsWhite ? '#F3F3F1' : '#403D39';
  }

  /* ============================ navigation ========================== */
  function showPly(ply, animate) {
    if (!game) return;
    ply = Math.max(0, Math.min(game.moves.length, ply));
    var step = Math.abs(ply - view) === 1;
    view = ply;
    board.setPosition(game.fens[ply], animate === undefined ? step : animate);
    var last = ply > 0 ? [indexOfAlg(game.moves[ply - 1].slice(0, 2)), indexOfAlg(game.moves[ply - 1].slice(2, 4))] : null;
    var p = buildPosition(game.fens[ply], []);
    var check = -1;
    if (p.inCheck(p.side)) check = idx88(p.kings[p.side === API.WHITE ? 0 : 1]);
    board.setHighlights({ last: last, check: check, hint: [] });
    var verdict = ply > 0 ? (game.review ? game.review.moves[ply - 1] : game.coach[ply - 1]) : null;
    board.setBadge(verdict ? indexOfAlg(game.moves[ply - 1].slice(2, 4)) : -1, verdict ? verdict.cls : null);
    var arrows = [];
    if (game.review && verdict && verdict.best && verdict.best !== game.moves[ply - 1] && ['best', 'book', 'brilliant', 'great', 'excellent'].indexOf(verdict.cls) < 0)
      arrows.push({ from: indexOfAlg(verdict.best.slice(0, 2)), to: indexOfAlg(verdict.best.slice(2, 4)), color: 'rgba(129,182,76,.85)' });
    board.setEngineArrows(arrows);
    if (game.review && game.review.evals[ply]) setEvalBar(game.review.evals[ply].white);
    else if (game.evals[ply]) setEvalBar(whiteScore(game.evals[ply].score, sideOf(game.fens[ply])));
    else setEvalBar(null);
    renderCaptured();
    updateInteractivity();
    highlightCurrentMove();
    if (currentView === 'review') renderComment();
    else updateNote();
    if (game.mode === 'analysis' && !game.result) analysePly(ply);
  }
  function highlightCurrentMove() {
    document.querySelectorAll('.mv').forEach(function (el) { el.classList.toggle('cur', +el.dataset.ply === view - 1); });
    // Keep the current move visible by scrolling the list itself; scrolling
    // the page would move the board on phones.
    var cur = document.querySelector('.mv.cur'), list = cur && cur.closest('.moves');
    if (!list || list.scrollHeight <= list.clientHeight) return;
    var row = cur.parentNode, top = row.offsetTop, bottom = top + row.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }
  // On stacked (phone/tablet) layouts, bring the board back into view.
  function boardToTop() {
    if (self.matchMedia && self.matchMedia('(max-width: 1100px)').matches && self.scrollY > 0) self.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ============================ persistence ========================= */
  function compactGame(g) {
    return { id: g.id, date: g.date, mode: g.mode, bot: g.bot, human: g.human, startFen: g.startFen, moves: g.moves, sans: g.sans,
      result: g.result, reason: g.reason, tc: g.tc, ratingDelta: g.ratingDelta, ratingAfter: g.ratingAfter, takebacks: g.takebacks,
      hints: g.hints, white: g.white, black: g.black, whiteElo: g.whiteElo || null, blackElo: g.blackElo || null, review: g.review };
  }
  function expandGame(r) {
    var g = newGameRecord({ mode: r.mode, bot: r.bot, human: r.human, startFen: r.startFen, tc: r.tc, white: r.white, black: r.black, whiteElo: r.whiteElo, blackElo: r.blackElo });
    Object.assign(g, { id: r.id, date: r.date, result: r.result, reason: r.reason, ratingDelta: r.ratingDelta, ratingAfter: r.ratingAfter,
      takebacks: r.takebacks || 0, hints: r.hints || 0, review: r.review || null });
    var p = new API.Position(g.startFen);
    r.moves.forEach(function (u) { var m = findMove(p, u); if (!m) throw new Error('Saved game has an illegal move'); g.sans.push(API.toSAN(p, m)); p.makeMove(m); g.moves.push(u); g.fens.push(p.fen()); });
    return { game: g, position: p };
  }
  function storeGame(g) {
    savedGames = savedGames.filter(function (s) { return s.id !== g.id; });
    savedGames.unshift(compactGame(g));
    savedGames = savedGames.slice(0, 40);
    while (!userSave('games', savedGames) && savedGames.length > 1) savedGames.pop();
  }
  function persistCurrent() {
    if (!game || game.result || (game.mode !== 'rated' && game.mode !== 'training')) return;
    var record = compactGame(game);
    record.clock = game.clock; record.coach = game.coach;
    userSave('current', record);
  }
  function resumeCurrent() {
    var r = accounts.load('current', null);
    if (!r || !Array.isArray(r.moves) || !C.botById(r.bot)) return false;
    try {
      var restored = expandGame(r);
      game = restored.game; live = restored.position; view = game.moves.length;
      game.coach = r.coach || {};
      game.clock = r.clock || null;
      if (game.clock) { game.clock.since = Date.now(); clockTimer = setInterval(tick, 100); }
      board.setOrientation(game.human);
      showPly(view, false);
      renderPlayers();
      setView('play');
      toast('Game resumed');
      afterTurnChange();
      return true;
    } catch (e) { userSave('current', null); return false; }
  }

  /* ============================== review ============================ */
  var REVIEW_TIME = { quick: 250, standard: 600, deep: 1500 };
  function startReview(g) {
    if (!g) return;
    if (game !== g) {
      stopEngines();
      game = g; live = buildPosition(g.startFen, g.moves);
      board.setOrientation(g.mode === 'rated' || g.mode === 'training' ? g.human : 'w');
      board.userArrows = []; board.userMarks = {};
      reviewTab = 'summary';
      view = 0;
      showPly(0, false);
      renderPlayers();
      boardToTop();
    }
    if (!g.review || !g.review.complete) reviewTab = 'summary';
    setView('review');
    if (g.review && g.review.complete) { showPly(view || 0, false); return; }
    var run = ++reviewRun, time = REVIEW_TIME[settings.depth] || 600, total = g.moves.length + 1, evals = [];
    g.reviewProgress = 0; g.reviewStage = 'moves';
    renderPanel();
    var seconds = {}, candidates = null;
    // After every position is analysed, search again (leaving the played move
    // out) where a move may be great or brilliant.
    var check = function (i) {
      if (run !== reviewRun || game !== g) return;
      if (i >= candidates.length) { completeReview(g, evals, seconds); return; }
      var ply = candidates[i];
      g.reviewStage = 'checking';
      analysisEngine.search({ fen: g.startFen, moves: g.moves.slice(0, ply), depth: 30, time: Math.round(time * 0.6), exclude: [g.moves[ply]] }).then(function (res) {
        if (run !== reviewRun || game !== g) return;
        seconds[ply] = { score: res.score, best: res.best };
        g.reviewProgress = 0.85 + 0.15 * (i + 1) / candidates.length; updateProgress(g);
        check(i + 1);
      }, function () { if (run === reviewRun) toast('Review stopped'); });
    };
    var step = function (ply) {
      if (run !== reviewRun || game !== g) return;
      if (ply >= total) {
        candidates = [];
        for (var k = 0; k < g.moves.length; k++) if (evals[k] && evals[k].best && needsSecond(g, k, evals[k])) candidates.push(k);
        check(0);
        return;
      }
      var p = buildPosition(g.startFen, g.moves.slice(0, ply)), status = API.gameStatus(p);
      if (status.over) {
        var score = status.reason === 'checkmate' ? -MATE : 0;
        evals[ply] = { score: score, best: null, list: [] };
        g.reviewProgress = 0.85 * (ply + 1) / total; updateProgress(g); step(ply + 1); return;
      }
      analysisEngine.search({ fen: g.startFen, moves: g.moves.slice(0, ply), depth: 30, time: time }).then(function (res) {
        if (run !== reviewRun || game !== g) return;
        evals[ply] = { score: res.score, best: res.best, list: res.list };
        g.reviewProgress = 0.85 * (ply + 1) / total; updateProgress(g);
        step(ply + 1);
      }, function () { if (run === reviewRun) toast('Review stopped'); });
    };
    step(0);
  }
  function completeReview(g, evals, seconds) {
    var moves = [];
    g.review = { complete: true, evals: [], moves: moves, time: REVIEW_TIME[settings.depth] || 600 };
    evals.forEach(function (e, ply) { g.review.evals[ply] = { white: whiteScore(e.score, sideOf(g.fens[ply])), best: e.best }; });
    for (var ply = 0; ply < g.moves.length; ply++) {
      var verdict = judgeMove(g, ply, evals[ply], evals[ply + 1], seconds && seconds[ply], moves[ply - 1]);
      moves.push({ cls: verdict.cls, accuracy: verdict.accuracy, best: verdict.best, bestSan: verdict.bestSan, san: verdict.san, color: verdict.color, before: verdict.before, after: verdict.after });
    }
    g.review.summary = C.summarize(moves);
    g.review.playedLike = { w: C.playedLike(g.review.summary.w), b: C.playedLike(g.review.summary.b) };
    if (g.result || g.mode === 'imported') storeGame(g);
    renderPanel();
    showPly(Math.min(view, g.moves.length), false);
  }
  function updateProgress(g) {
    var bar = document.querySelector('.progress i');
    if (bar) bar.style.width = Math.round(g.reviewProgress * 100) + '%';
    var label = document.querySelector('.progress-label');
    if (label) label.textContent = g.reviewStage === 'checking' ? 'Checking the critical moves…'
      : 'Analysing move ' + Math.min(g.moves.length, Math.round(g.reviewProgress / 0.85 * (g.moves.length + 1))) + ' of ' + g.moves.length + '…';
  }

  /* ============================== panels ============================ */
  function setView(name) {
    currentView = name;
    document.querySelectorAll('.nav button').forEach(function (b) { b.classList.toggle('on', b.dataset.view === name); });
    renderPanel();
  }
  var labMount = h('div', { id: 'labMount' });
  self.ArbiterUI.labMount = labMount;
  function renderPanel() {
    var panel = $('panel');
    if (labMount.parentNode) labMount.parentNode.removeChild(labMount);
    panel.innerHTML = '';
    if (currentView === 'play') { if (game && (game.mode === 'rated' || game.mode === 'training' || game.mode === 'analysis') && (!game.result || game === lastFinished())) renderGamePanel(panel); else renderSetup(panel); }
    else if (currentView === 'review') renderReviewPanel(panel);
    else if (currentView === 'profile') renderProfile(panel);
    else if (currentView === 'lab') renderLab(panel);
    highlightCurrentMove();
    updateNote();
  }
  function lastFinished() { return game && game.result ? game : null; }
  function head(title, sub) { return h('div', { class: 'panel-head' }, [h('div', {}, [h('h2', { text: title }), sub ? h('div', { class: 'sub', text: sub }) : null])]); }

  function renderSetup(panel) {
    var bot = C.botById(setup.bot);
    if (game) { stopEngines(); game = null; live = null; view = 0; clearInterval(clockTimer); }
    board.setOrientation(setup.color === 'b' ? 'b' : 'w');
    board.setPosition(START_FEN, false);
    board.setHighlights({ last: null, check: -1, hint: [] });
    board.setEngineArrows([]); board.setBadge(-1);
    board.interactive = false; board.root.classList.remove('interactive');
    setEvalBar(null);
    renderPlayers();
    panel.appendChild(head('Play vs Bot', 'Rated on Arbiter’s own scale'));
    var body = h('div', { class: 'panel-body' });
    var av = h('div', { class: 'avatar', text: bot.name[0], style: 'background:' + bot.color });
    body.appendChild(h('div', { class: 'bot-hero' }, [av, h('div', {}, [h('div', { class: 'who' }, [bot.name, h('span', { text: bot.rating })]), h('div', { class: 'bio', text: bot.bio })])]));
    var grid = h('div', { class: 'bot-grid' });
    C.BOTS.forEach(function (b) {
      grid.appendChild(h('button', { class: b.id === setup.bot ? 'on' : '', 'aria-label': b.name + ' ' + b.rating, onclick: function () { setup.bot = b.id; userSave('setup', setup); renderPanel(); } },
        [h('div', { class: 'avatar', text: b.name[0], style: 'background:' + b.color }), h('small', { text: b.rating })]));
    });
    body.appendChild(grid);
    body.appendChild(h('div', { class: 'section-label', text: 'I play as' }));
    var seg = h('div', { class: 'seg' });
    [['w', 'White'], ['r', 'Random'], ['b', 'Black']].forEach(function (c) {
      var icon = h('i', { class: 'kpiece' });
      icon.style.backgroundImage = c[0] === 'r' ? 'linear-gradient(90deg,#fff 50%,#333 50%)' : PIECES.dataUri(c[0], 'k');
      if (c[0] === 'r') { icon.style.borderRadius = '50%'; icon.style.backgroundSize = '100%'; }
      seg.appendChild(h('button', { class: setup.color === c[0] ? 'on' : '', onclick: function () { setup.color = c[0]; userSave('setup', setup); renderPanel(); } }, [icon, c[1]]));
    });
    body.appendChild(seg);
    body.appendChild(h('div', { class: 'section-label', text: 'Time control' }));
    var chips = h('div', { class: 'chips' });
    C.TIME_CONTROLS.forEach(function (t) {
      chips.appendChild(h('button', { class: setup.tc === t.id ? 'on' : '', onclick: function () { setup.tc = t.id; userSave('setup', setup); renderPanel(); } }, [t.label]));
    });
    body.appendChild(chips);
    body.appendChild(h('div', { class: 'section-label', text: 'Mode' }));
    var modes = h('div', { class: 'seg' });
    [['rated', 'Rated'], ['training', 'Training']].forEach(function (m) {
      modes.appendChild(h('button', { class: setup.mode === m[0] ? 'on' : '', onclick: function () { setup.mode = m[0]; userSave('setup', setup); renderPanel(); } }, [m[1]]));
    });
    body.appendChild(modes);
    body.appendChild(h('div', { class: 'mode-note', text: setup.mode === 'rated'
      ? 'Your rating changes after the game. No hints or takebacks.'
      : 'A coach grades every move, offers hints and lets you take moves back. Unrated.' }));
    body.appendChild(h('div', { class: 'links' }, [
      h('button', { class: 'btn ghost', onclick: function () { startGame({ mode: 'analysis' }); } }, ['Analysis board']),
      h('button', { class: 'btn ghost', onclick: importDialog }, ['Import PGN'])
    ]));
    panel.appendChild(body);
    panel.appendChild(h('div', { class: 'panel-foot dock' }, [h('button', { class: 'btn primary block', onclick: function () {
      var color = setup.color === 'r' ? (Math.random() < 0.5 ? 'w' : 'b') : setup.color;
      startGame({ mode: setup.mode, bot: setup.bot, human: color, tc: setup.tc });
    } }, ['Play'])]));
  }

  function moveListEl(annotate) {
    var list = h('div', { class: 'moves', role: 'list' });
    if (!game) return list;
    var startBlack = sideOf(game.startFen) === 'b', number = +game.startFen.split(' ')[5] || 1;
    var row = null;
    game.sans.forEach(function (san, i) {
      var whiteMove = startBlack ? i % 2 === 1 : i % 2 === 0;
      if (whiteMove || !row) {
        row = h('div', { class: 'mrow' }, [h('span', { class: 'n', text: (number + Math.floor((i + (startBlack ? 1 : 0)) / 2)) + '.' })]);
        if (!whiteMove) row.appendChild(h('span', { text: '…', style: 'padding-left:8px;color:var(--faint)' }));
        list.appendChild(row);
      }
      var verdict = annotate ? (game.review ? game.review.moves[i] : game.coach[i]) : null;
      var cell = h('span', { class: 'mv', 'data-ply': i, role: 'listitem', onclick: function () { showPly(i + 1, true); } });
      if (verdict && ['inaccuracy', 'mistake', 'blunder', 'miss', 'brilliant', 'great', 'book'].indexOf(verdict.cls) >= 0) {
        var info = C.CLASSES[verdict.cls];
        cell.appendChild(h('span', { class: 'ic', text: info.symbol.length > 2 ? '' : info.symbol, style: 'background:' + info.color }));
      }
      cell.appendChild(document.createTextNode(san));
      row.appendChild(cell);
    });
    return list;
  }
  function refreshPanel() { if (currentView === 'play') renderPanel(); else renderMoveList(); }
  function renderMoveList() {
    var old = document.querySelector('.moves');
    if (!old) return;
    var fresh = moveListEl(currentView === 'review' || (game && game.mode === 'training'));
    old.parentNode.replaceChild(fresh, old);
    highlightCurrentMove();
    var ob = document.querySelector('.opening b');
    if (ob) ob.textContent = C.openingName(game.sans) || (game.startFen === START_FEN ? 'Starting position' : 'Custom position');
  }
  function navRow() {
    return h('div', { class: 'navrow' }, [
      h('button', { class: 'first', html: ICONS.first, 'aria-label': 'First move', onclick: function () { navigate(0, false); } }),
      h('button', { class: 'prev', html: ICONS.prev, 'aria-label': 'Previous move', onclick: function () { navigate(view - 1, true); } }),
      h('button', { class: 'next', html: ICONS.next, 'aria-label': 'Next move', onclick: function () { navigate(view + 1, true); } }),
      h('button', { class: 'last', html: ICONS.last, 'aria-label': 'Last move', onclick: function () { navigate(game.moves.length, false); } })
    ]);
  }
  function navigate(ply, animate) {
    if (currentView === 'review' && reviewTab === 'summary') { openMoment(Math.max(0, Math.min(game.moves.length, ply))); return; }
    showPly(ply, animate);
  }
  // A control button: icon plus a label that phones may hide.
  function ctl(icon, label, onclick, extra) {
    return h('button', { class: 'btn' + (extra ? ' ' + extra : ''), onclick: onclick, title: label, 'aria-label': label },
      [h('span', { class: 'ic', html: icon }), label && !/flip/i.test(label) ? h('span', { class: 'lbl', text: label }) : null]);
  }
  // The buttons under the panel on desktop; a bar fixed to the bottom of the
  // screen on phones and tablets, so they stay next to the board.
  function dock(buttons) {
    var controls = h('div', { class: 'controls' }, buttons);
    return h('div', { class: 'dock' + (buttons.length >= 3 ? ' compact' : '') }, [controls, navRow()]);
  }
  function renderGamePanel(panel) {
    var g = game, bot = botOf(g);
    var title = g.mode === 'analysis' ? 'Analysis board' : (g.mode === 'training' ? 'Training vs ' : 'Rated vs ') + (bot ? bot.name : '');
    var tc = null; C.TIME_CONTROLS.forEach(function (t) { if (t.id === g.tc) tc = t; });
    panel.appendChild(head(title, g.mode === 'analysis' ? 'Move both sides; the engine evaluates every position' : (tc && tc.base ? tc.label + ' · ' : '') + (g.mode === 'rated' ? 'Rated' : 'Coach on · unrated')));
    panel.appendChild(h('div', { class: 'opening' }, ['Opening: ', h('b', { text: C.openingName(g.sans) || (g.startFen === START_FEN ? 'Starting position' : 'Custom position') })]));
    if (g.mode === 'analysis') panel.appendChild(h('div', { class: 'engine-line', html: '<b>…</b>' }));
    panel.appendChild(moveListEl(g.mode === 'training'));
    if (g.mode === 'training' && g.feedback && g.feedback.ply === g.moves.length - 1 || (g.mode === 'training' && g.feedback && g.feedback.ply === g.moves.length - 2)) panel.appendChild(coachBox(g.feedback.verdict));
    var buttons = [];
    if (g.result) {
      buttons.push(ctl(ICONS.review, 'Game review', function () { startReview(g); }, 'keep-label'));
      buttons.push(ctl(ICONS.plus, 'New game', function () { game = null; setView('play'); renderPlayers(); }, 'keep-label'));
    } else if (g.mode === 'analysis') {
      buttons.push(ctl(ICONS.undo, 'Undo', takeback));
      buttons.push(ctl(ICONS.flip, 'Flip board', flip));
      buttons.push(ctl(ICONS.review, 'Review', function () { if (g.moves.length) { g.result = '*'; g.reason = 'analysis'; storeGame(g); startReview(g); } }));
    } else {
      if (g.mode === 'training') {
        buttons.push(ctl(ICONS.undo, 'Undo', takeback));
        buttons.push(ctl(ICONS.bulb, 'Hint', showHint));
      } else buttons.push(ctl(ICONS.half, 'Draw', offerDraw));
      var abort = g.moves.length < 2 && g.mode === 'rated';
      buttons.push(ctl(ICONS.flag, abort ? 'Abort' : 'Resign', resign));
      buttons.push(ctl(ICONS.flip, 'Flip board', flip));
    }
    panel.appendChild(dock(buttons));
  }
  function coachBox(v) {
    var info = C.CLASSES[v.cls], g = game;
    var acts = h('div', { class: 'acts' });
    if (['inaccuracy', 'mistake', 'blunder', 'miss'].indexOf(v.cls) >= 0 && !g.result) {
      acts.appendChild(h('button', { class: 'btn small', onclick: function () { takeback(); } }, ['Retry']));
      if (v.best) acts.appendChild(h('button', { class: 'btn small ghost', onclick: function () {
        board.setEngineArrows([{ from: indexOfAlg(v.best.slice(0, 2)), to: indexOfAlg(v.best.slice(2, 4)), color: 'rgba(129,182,76,.85)' }]);
      } }, ['Show best']));
    }
    return h('div', { class: 'coachbox' }, [
      h('div', { class: 'big', text: info.symbol, style: 'background:' + info.color }),
      h('div', { class: 'txt' }, [h('b', { text: info.label, style: 'color:' + info.color }), C.describe(v), acts])
    ]);
  }

  function renderReviewPanel(panel) {
    var g = game && (game.result || game.mode === 'imported') ? game : null;
    if (!g) {
      panel.appendChild(head('Game review', 'Classify every move, find the turning points'));
      var body = h('div', { class: 'panel-body' });
      body.appendChild(h('div', { class: 'empty', text: 'Finish a game, pick one below, or import a PGN to review it.' }));
      body.appendChild(h('button', { class: 'btn block', onclick: importDialog }, ['Import PGN']));
      body.appendChild(h('div', { class: 'section-label', text: 'Recent games', style: 'margin-top:18px' }));
      body.appendChild(gamesList(8));
      panel.appendChild(body);
      return;
    }
    var titleBot = botOf(g);
    panel.appendChild(head('Game review', (titleBot ? 'vs ' + titleBot.name + ' · ' : '') + (g.result || '') + (g.reason ? ' · ' + g.reason : '')));
    if (!g.review || !g.review.complete) {
      var b = h('div', { class: 'panel-body' });
      b.appendChild(h('div', { class: 'progress-label', text: 'Analysing…' }));
      b.appendChild(h('div', { class: 'progress' }, [h('i', { style: 'width:' + Math.round((g.reviewProgress || 0) * 100) + '%' })]));
      b.appendChild(h('div', { class: 'mode-note', text: 'Arbiter searches every position (' + settings.depth + ' depth; change in settings). You can keep browsing the moves.' }));
      if (reviewRun && g.reviewProgress === undefined) b.appendChild(h('button', { class: 'btn', onclick: function () { startReview(g); } }, ['Start review']));
      panel.appendChild(b);
      panel.appendChild(moveListEl(false));
      panel.appendChild(navRow());
      return;
    }
    var tabs = h('div', { class: 'tabs', role: 'tablist' });
    [['summary', 'Summary'], ['moves', 'Moves']].forEach(function (t) {
      tabs.appendChild(h('button', { class: reviewTab === t[0] ? 'on' : '', role: 'tab', 'aria-selected': String(reviewTab === t[0]),
        onclick: function () { reviewTab = t[0]; renderPanel(); } }, [t[1]]));
    });
    panel.appendChild(tabs);
    if (reviewTab === 'summary') renderReviewSummary(panel, g);
    else renderReviewMoves(panel, g);
  }
  function openMoment(ply) { reviewTab = 'moves'; renderPanel(); showPly(ply, false); boardToTop(); }
  function renderReviewSummary(panel, g) {
    var s = g.review.summary, body = h('div', { class: 'panel-body' });
    function side(color) {
      var info = playerInfo(color);
      return h('div', { class: 'side' }, [h('div', { class: 'avatar', text: info.initial, style: 'background:' + info.color + ';color:' + (color === 'b' && !botOf(g) ? '#fff' : '#15171A') }),
        h('div', { class: 'who', text: info.name }),
        h('div', { class: 'acc' + (color === 'w' ? ' w' : ''), text: s[color].accuracy === null ? '–' : s[color].accuracy.toFixed(1) })]);
    }
    body.appendChild(h('div', { class: 'review-top' }, [side('w'), h('div', { class: 'lbl', text: 'Accuracy' }), side('b')]));
    var pl = playedLikeOf(g);
    function plBox(color) { return h('div', { class: 'pl-box' + (color === 'w' ? ' w' : ''), text: pl[color] === null ? '–' : String(pl[color]) }); }
    body.appendChild(h('div', { class: 'review-top played-like', title: 'The rating on Arbiter’s scale that this play resembles, from the accuracy of the moves after the opening book' },
      [plBox('w'), h('div', { class: 'lbl', text: 'Played like' }), plBox('b')]));
    body.appendChild(evalGraph(g));
    var table = h('table', { class: 'counts' });
    C.CLASS_ORDER.forEach(function (cls) {
      var info = C.CLASSES[cls];
      if (cls === 'miss' && !s.w.counts.miss && !s.b.counts.miss) return;
      table.appendChild(h('tr', { class: s.w.counts[cls] || s.b.counts[cls] ? '' : 'zero' }, [h('td', { class: 'v', text: String(s.w.counts[cls]), style: s.w.counts[cls] ? 'color:' + info.color : '' }),
        h('td', {}, [h('div', { class: 'c' }, [h('span', { class: 'ic', text: info.symbol, style: 'background:' + info.color }), info.label])]),
        h('td', { class: 'v', text: String(s.b.counts[cls]), style: s.b.counts[cls] ? 'color:' + info.color : '' })]));
    });
    body.appendChild(table);
    var keys = h('div', { class: 'keymoments' });
    g.review.moves.forEach(function (m, i) {
      if (['blunder', 'mistake', 'miss', 'brilliant', 'great'].indexOf(m.cls) < 0) return;
      var info = C.CLASSES[m.cls];
      keys.appendChild(h('button', { onclick: function () { openMoment(i + 1); } }, [h('span', { class: 'ic', text: info.symbol, style: 'background:' + info.color }),
        h('span', { text: moveNumberLabel(g, i) + m.san }), h('span', { class: 'kl', text: info.label, style: 'color:' + info.color })]));
    });
    if (keys.children.length) { body.appendChild(h('div', { class: 'section-label', text: 'Key moments' })); body.appendChild(keys); }
    panel.appendChild(body);
    panel.appendChild(h('div', { class: 'panel-foot dock' }, [h('button', { class: 'btn primary block', onclick: function () { openMoment(view || 1); } }, ['Step through the moves'])]));
  }
  // Older saved reviews have no stored estimate; work it out from the summary.
  function playedLikeOf(g) {
    var r = g.review || {};
    if (r.playedLike) return r.playedLike;
    var s = r.summary;
    return { w: s ? C.playedLike(s.w) : null, b: s ? C.playedLike(s.b) : null };
  }
  function moveNumberLabel(g, i) {
    var startBlack = sideOf(g.startFen) === 'b', number = +g.startFen.split(' ')[5] || 1;
    var n = number + Math.floor((i + (startBlack ? 1 : 0)) / 2), whiteMove = startBlack ? i % 2 === 1 : i % 2 === 0;
    return n + (whiteMove ? '. ' : '… ');
  }
  function renderReviewMoves(panel, g) {
    panel.appendChild(h('div', { class: 'comment', id: 'reviewComment' }));
    var graph = evalGraph(g); graph.classList.add('slim');
    panel.appendChild(h('div', { class: 'graph-wrap' }, [graph]));
    panel.appendChild(moveListEl(true));
    panel.appendChild(dock([
      ctl(ICONS.bulb, 'Practice', function () { practiceFromHere(g); }, 'keep-label'),
      ctl(ICONS.copy, 'PGN', function () { copyPgn(g); }),
      ctl(ICONS.flip, 'Flip board', flip)
    ]));
    renderComment();
  }
  function renderComment() {
    fillComment($('reviewComment'));
    updateNote();
  }
  function fillComment(el) {
    if (!el || !game || !game.review || !game.review.complete) return;
    el.innerHTML = '';
    if (view === 0) { el.appendChild(h('div', { class: 'txt', text: 'Starting position. Use the arrows or click a move to step through the game.' })); return; }
    var m = game.review.moves[view - 1], info = C.CLASSES[m.cls];
    el.appendChild(h('div', { class: 'big', text: info.symbol, style: 'background:' + info.color }));
    el.appendChild(h('div', { class: 'txt', style: 'flex:1' }, [h('b', { text: info.label, style: 'color:' + info.color + ';display:block' }), C.describe(m)]));
    el.appendChild(h('div', { class: 'ev', text: fmtScore(game.review.evals[view].white) }));
  }
  function evalGraph(g) {
    var ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), n = g.moves.length, W = 300, H = 80;
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'graph');
    var pts = g.review.evals.map(function (e, i) { var pct = C.winPercent(e.white); if (Math.abs(e.white) > MATE - 200) pct = e.white > 0 ? 100 : 0; return [n ? i / n * W : 0, H - pct / 100 * H]; });
    var area = document.createElementNS(ns, 'path');
    area.setAttribute('d', 'M0 ' + H + ' ' + pts.map(function (p) { return 'L' + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join(' ') + ' L' + W + ' ' + H + 'Z');
    area.setAttribute('fill', '#F3F3F1');
    svg.appendChild(area);
    var mid = document.createElementNS(ns, 'line');
    mid.setAttribute('x1', 0); mid.setAttribute('x2', W); mid.setAttribute('y1', H / 2); mid.setAttribute('y2', H / 2);
    mid.setAttribute('stroke', 'rgba(128,128,128,.6)'); mid.setAttribute('stroke-width', 0.6);
    svg.appendChild(mid);
    g.review.moves.forEach(function (m, i) {
      if (['blunder', 'mistake', 'miss', 'brilliant', 'great'].indexOf(m.cls) < 0) return;
      var dot = document.createElementNS(ns, 'circle');
      dot.setAttribute('cx', pts[i + 1][0]); dot.setAttribute('cy', pts[i + 1][1]); dot.setAttribute('r', 2.6);
      dot.setAttribute('fill', C.CLASSES[m.cls].color); dot.setAttribute('stroke', '#222'); dot.setAttribute('stroke-width', 0.6);
      svg.appendChild(dot);
    });
    var cursor = document.createElementNS(ns, 'line');
    cursor.setAttribute('y1', 0); cursor.setAttribute('y2', H); cursor.setAttribute('stroke', '#7DB34E'); cursor.setAttribute('stroke-width', 1.2);
    cursor.setAttribute('class', 'graph-cursor');
    svg.appendChild(cursor);
    function place() { var x = n ? view / n * W : 0; cursor.setAttribute('x1', x); cursor.setAttribute('x2', x); }
    place();
    svg.addEventListener('click', function (e) {
      var r = svg.getBoundingClientRect();
      showPly(Math.round((e.clientX - r.left) / r.width * n), false);
    });
    graphCursor = place;
    return svg;
  }
  var graphCursor = null;

  function practiceFromHere(g) {
    var fen = g.fens[view], side = sideOf(fen);
    var bot = C.botById(setup.bot);
    startGame({ mode: 'training', bot: bot.id, human: side, startFen: fen, tc: 'none' });
    toast('Training from move ' + (Math.floor(view / 2) + 1) + ' vs ' + bot.name);
  }

  function renderProfile(panel) {
    var u = me(), accountLine = !u ? '' : u.kind === 'guest' ? 'Guest · your rating and games are not saved' :
      u.kind === 'cloud' ? 'Signed in' + (u.email ? ' · ' + u.email : '') : 'Account saved in this browser';
    var top = head(myName(), accountLine);
    if (u) top.appendChild(h('button', { class: 'btn small', onclick: u.kind === 'guest' ? signOut : function () { confirmDialog('Sign out of ' + u.username + '?', 'Sign out', signOut); } },
      [u.kind === 'guest' ? 'Sign in' : 'Sign out']));
    panel.appendChild(top);
    var body = h('div', { class: 'panel-body' });
    var p = profile;
    body.appendChild(h('div', { class: 'rating-card' }, [
      h('div', { class: 'avatar', text: myInitial(), style: 'width:64px;height:64px;font-size:28px;background:#7DB34E' }),
      h('div', {}, [h('div', { class: 'label', text: 'Rating' }), h('div', { class: 'num', text: String(p.rating) }),
        p.games < 10 ? h('div', { class: 'prov', text: 'Provisional · ' + (10 - p.games) + ' more rated game' + (10 - p.games === 1 ? '' : 's') }) : null,
        h('div', { class: 'meta', text: 'Peak ' + p.peak + ' · ' + p.games + ' rated game' + (p.games === 1 ? '' : 's') })])
    ]));
    body.appendChild(ratingChart(p));
    body.appendChild(h('div', { class: 'stats' }, [
      h('div', {}, [h('b', { text: String(p.wins), style: 'color:var(--accent)' }), h('span', { text: 'Wins' })]),
      h('div', {}, [h('b', { text: String(p.draws) }), h('span', { text: 'Draws' })]),
      h('div', {}, [h('b', { text: String(p.losses), style: 'color:var(--danger)' }), h('span', { text: 'Losses' })])
    ]));
    body.appendChild(h('div', { class: 'section-label', text: 'Recent games', style: 'margin-top:18px' }));
    body.appendChild(gamesList(20));
    body.appendChild(h('div', { class: 'mode-note', text: 'Ratings start at ' + C.START_RATING + '. Each bot has a fixed rating on Arbiter’s scale; wins against stronger bots gain more. These numbers are not FIDE or chess-site ratings.' }));
    body.appendChild(h('button', { class: 'btn ghost small', style: 'margin-top:12px', onclick: function () {
      confirmDialog('Reset your rating and game history?', 'Reset', function () { profile = C.newProfile(); userSave('profile', profile); savedGames = []; userSave('games', savedGames); renderRatingChip(); renderPanel(); });
    } }, ['Reset rating']));
    panel.appendChild(body);
  }
  function ratingChart(p) {
    var ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), W = 360, H = 150, pad = 18;
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('class', 'chart');
    var points = [C.START_RATING].concat(p.history.map(function (e) { return e.rating; }));
    if (points.length < 2) {
      var t = document.createElementNS(ns, 'text'); t.setAttribute('x', W / 2); t.setAttribute('y', H / 2); t.setAttribute('text-anchor', 'middle');
      t.setAttribute('fill', '#9AA3AE'); t.setAttribute('font-size', 13); t.textContent = 'Play a rated game to start your chart';
      svg.appendChild(t); return svg;
    }
    var lo = Math.min.apply(null, points) - 20, hi = Math.max.apply(null, points) + 20;
    var xy = points.map(function (r, i) { return [pad + i / (points.length - 1) * (W - 2 * pad), H - pad - (r - lo) / (hi - lo) * (H - 2 * pad)]; });
    var area = document.createElementNS(ns, 'path');
    area.setAttribute('d', 'M' + xy[0][0] + ' ' + (H - pad) + xy.map(function (q) { return 'L' + q[0].toFixed(1) + ' ' + q[1].toFixed(1); }).join('') + 'L' + xy[xy.length - 1][0] + ' ' + (H - pad) + 'Z');
    area.setAttribute('fill', 'rgba(125,179,78,.16)'); svg.appendChild(area);
    var line = document.createElementNS(ns, 'path');
    line.setAttribute('d', xy.map(function (q, i) { return (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1); }).join(''));
    line.setAttribute('fill', 'none'); line.setAttribute('stroke', '#7DB34E'); line.setAttribute('stroke-width', 2.4); line.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(line);
    [[hi - 20, pad + 4], [lo + 20, H - pad - 4]].forEach(function (label) {
      var t = document.createElementNS(ns, 'text'); t.setAttribute('x', 4); t.setAttribute('y', label[1]); t.setAttribute('fill', '#6D7580'); t.setAttribute('font-size', 10);
      t.textContent = Math.round(label[0]); svg.appendChild(t);
    });
    var end = xy[xy.length - 1], dot = document.createElementNS(ns, 'circle');
    dot.setAttribute('cx', end[0]); dot.setAttribute('cy', end[1]); dot.setAttribute('r', 4); dot.setAttribute('fill', '#7DB34E'); svg.appendChild(dot);
    return svg;
  }
  function gamesList(limit) {
    var wrap = h('div', { class: 'games' });
    if (!savedGames.length) { wrap.appendChild(h('div', { class: 'empty', text: 'No games yet.' })); return wrap; }
    savedGames.slice(0, limit).forEach(function (r) {
      var bot = C.botById(r.bot), outcome = 'draw', label = '½';
      if (r.mode === 'rated' || r.mode === 'training') {
        var won = r.result === (r.human === 'w' ? '1-0' : '0-1'), lost = r.result === (r.human === 'w' ? '0-1' : '1-0');
        outcome = won ? 'win' : lost ? 'loss' : 'draw'; label = won ? '+' : lost ? '−' : '½';
      } else { label = r.result === '1-0' ? '1' : r.result === '0-1' ? '0' : '½'; }
      var title = bot ? 'vs ' + bot.name + ' (' + bot.rating + ')' : (r.white || 'White') + ' – ' + (r.black || 'Black');
      var meta = [r.mode === 'rated' ? 'Rated' : r.mode === 'training' ? 'Training' : r.mode === 'imported' ? 'Imported' : 'Analysis', Math.ceil(r.moves.length / 2) + ' moves'];
      if (r.review && r.review.summary && (r.mode === 'rated' || r.mode === 'training')) {
        var acc = r.review.summary[r.human].accuracy, like = playedLikeOf(r)[r.human];
        if (acc !== null) meta.push(acc.toFixed(0) + '% acc');
        if (like !== null) meta.push('played like ' + like);
      }
      var right = h('div', { class: 'd' }, [timeAgo(r.date)]);
      if (r.ratingDelta !== null && r.ratingDelta !== undefined) right.insertBefore(h('div', { class: 'delta ' + (r.ratingDelta >= 0 ? 'up' : 'down'), text: (r.ratingDelta >= 0 ? '+' : '') + r.ratingDelta }), right.firstChild);
      wrap.appendChild(h('button', { onclick: function () { openSaved(r); } }, [h('span', { class: 'res ' + outcome, text: label }),
        h('div', {}, [h('div', { text: title, style: 'font-weight:700' }), h('div', { text: meta.join(' · '), style: 'color:var(--muted);font-size:12px' })]), right]));
    });
    return wrap;
  }
  function openSaved(r) {
    try { var restored = expandGame(r); startReview(restored.game); }
    catch (e) { toast('This saved game could not be opened'); }
  }
  function renderLab(panel) {
    panel.appendChild(head('Engine lab', 'Let Arbiter train its own neural evaluation'));
    var body = h('div', { class: 'panel-body' });
    body.appendChild(labMount);
    panel.appendChild(body);
  }

  /* ============================= dialogs ============================ */
  function modal(content) {
    var m = h('div', { class: 'modal', onclick: function (e) { if (e.target === m) m.remove(); } }, [content]);
    document.body.appendChild(m);
    return m;
  }
  function confirmDialog(text, action, fn) {
    var m = modal(h('div', { class: 'dialog' }, [h('div', { class: 'hd' }, [h('h3', { text: text, style: 'font-size:19px' })]),
      h('div', { class: 'bd' }, [h('div', { class: 'row' }, [
        h('button', { class: 'btn', onclick: function () { m.remove(); } }, ['Cancel']),
        h('button', { class: 'btn primary', style: 'font-size:16px;padding:11px', onclick: function () { m.remove(); fn(); } }, [action])])])]));
  }
  function showResultModal() {
    var g = game;
    if (!g || !g.result) return;
    var bot = botOf(g), human = g.human;
    var won = g.result === (human === 'w' ? '1-0' : '0-1'), lost = g.result === (human === 'w' ? '0-1' : '1-0');
    var title = g.reason === 'aborted' ? 'Game aborted' : won ? 'You won!' : lost ? bot.name + ' won' : 'Draw';
    var you = h('div', { class: 'avatar', text: myInitial(), style: 'background:#7DB34E' });
    var them = h('div', { class: 'avatar', text: bot.name[0], style: 'background:' + bot.color });
    var score = g.result === '1/2-1/2' ? '½ – ½' : won ? '1 – 0' : '0 – 1';
    var delta = null;
    if (g.mode === 'rated' && g.ratingDelta !== null) {
      delta = h('div', { class: 'delta' }, ['Rating ', h('b', { text: String(g.ratingAfter) }), ' ',
        h('span', { class: g.ratingDelta >= 0 ? 'up' : 'down', text: '(' + (g.ratingDelta >= 0 ? '+' : '') + g.ratingDelta + ')' })]);
    } else if (g.mode === 'training') delta = h('div', { class: 'delta', text: 'Training game · unrated' });
    var m = modal(h('div', { class: 'dialog' }, [
      h('div', { class: 'hd' }, [h('h3', { text: title }), h('div', { class: 'why', text: 'by ' + g.reason })]),
      h('div', { class: 'bd' }, [h('div', { class: 'vs' }, [you, h('div', { class: 'score', text: score }), them]), delta,
        h('button', { class: 'btn primary block', onclick: function () { m.remove(); startReview(g); } }, ['Game review']),
        h('div', { class: 'row' }, [
          h('button', { class: 'btn', onclick: function () { m.remove(); startGame({ mode: g.mode, bot: g.bot, human: other(g.human), tc: g.tc }); } }, ['Rematch']),
          h('button', { class: 'btn', onclick: function () { m.remove(); game = null; renderPlayers(); setView('play'); } }, ['New bot'])])])
    ]));
    Sound.end();
    renderPanel();
  }
  function importDialog() {
    var area = h('textarea', { placeholder: 'Paste a PGN here…', 'aria-label': 'PGN text' });
    var err = h('div', { class: 'mode-note', style: 'color:var(--danger)' });
    var m = modal(h('div', { class: 'dialog' }, [h('div', { class: 'hd' }, [h('h3', { text: 'Import a game', style: 'font-size:20px' })]),
      h('div', { class: 'bd' }, [area, err, h('div', { class: 'row' }, [
        h('button', { class: 'btn', onclick: function () { m.remove(); } }, ['Cancel']),
        h('button', { class: 'btn primary', style: 'font-size:16px;padding:11px', onclick: function () {
          try { var g = importPgn(area.value); m.remove(); storeGame(g); startReview(g); }
          catch (e) { err.textContent = e.message; }
        } }, ['Review'])])])]));
    area.focus();
  }
  function importPgn(text) {
    var parsed = C.parsePgn(text);
    if (!parsed.moves.length) throw new Error('No moves found in that PGN');
    var fen = parsed.tags.FEN || START_FEN;
    var elo = function (tag) { var n = parseInt(parsed.tags[tag], 10); return n >= 100 && n <= 3500 ? n : null; };
    var g = newGameRecord({ mode: 'imported', startFen: fen, white: parsed.tags.White, black: parsed.tags.Black, whiteElo: elo('WhiteElo'), blackElo: elo('BlackElo') });
    var p = new API.Position(fen);
    parsed.moves.forEach(function (san, i) {
      var m = API.parseSAN(p, san);
      if (!m) throw new Error('Move ' + (i + 1) + ' (' + san + ') is not legal here');
      g.sans.push(API.toSAN(p, m)); g.moves.push(uciOf(m)); p.makeMove(m); g.fens.push(p.fen());
    });
    var status = API.gameStatus(p);
    g.result = parsed.result && parsed.result !== '*' ? parsed.result : status.over ? status.result : '*';
    g.reason = status.over ? status.reason : 'imported';
    return g;
  }
  function copyPgn(g) {
    var bot = botOf(g), you = myName(), tags = { Event: g.mode === 'rated' ? 'Rated game' : g.mode === 'training' ? 'Training game' : 'Arbiter game', Site: 'Arbiter',
      Date: new Date(g.date).toISOString().slice(0, 10).replace(/-/g, '.'), White: g.white || (bot ? (g.human === 'w' ? you : bot.name) : 'White'),
      Black: g.black || (bot ? (g.human === 'b' ? you : bot.name) : 'Black'), Result: g.result || '*' };
    if (g.startFen !== START_FEN) { tags.SetUp = '1'; tags.FEN = g.startFen; }
    var startPly = sideOf(g.startFen) === 'b' ? 1 : 0;
    var text = C.buildPgn(tags, g.sans, g.result || '*', startPly + 2 * ((+g.startFen.split(' ')[5] || 1) - 1));
    var done = function () { toast('PGN copied'); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); });
    else fallbackCopy(text);
  }
  function fallbackCopy(text) {
    var area = h('textarea', { style: 'position:fixed;opacity:0' }); area.value = text; document.body.appendChild(area); area.select();
    try { document.execCommand('copy'); toast('PGN copied'); } catch (e) { toast('Copy failed'); }
    area.remove();
  }
  function settingsDialog() {
    function toggle(label, key, after) {
      var sw = h('button', { class: 'switch' + (settings[key] ? ' on' : ''), role: 'switch', 'aria-checked': String(!!settings[key]), 'aria-label': label });
      sw.onclick = function () { settings[key] = !settings[key]; sw.classList.toggle('on', settings[key]); sw.setAttribute('aria-checked', String(settings[key])); applySettings(); if (after) after(); };
      return h('div', { class: 'setting' }, [h('span', { text: label }), sw]);
    }
    function choice(label, key, options, after) {
      var sel = h('select', { 'aria-label': label, onchange: function () { settings[key] = sel.value; applySettings(); if (after) after(); } });
      options.forEach(function (o) { var opt = h('option', { value: o[0], text: o[1] }); if (settings[key] === o[0]) opt.selected = true; sel.appendChild(opt); });
      return h('div', { class: 'setting' }, [h('span', { text: label }), sel]);
    }
    var themes = h('div', { class: 'themes' });
    [['green', '#EBECD0', '#739552'], ['walnut', '#F0D9B5', '#B58863'], ['ocean', '#DEE3E6', '#7A9DB5'], ['slate', '#C8CDD2', '#6B7A8A'], ['rose', '#F2E1DA', '#C27D7A']].forEach(function (t) {
      themes.appendChild(h('button', { class: settings.theme === t[0] ? 'on' : '', 'aria-label': t[0] + ' board', onclick: function () {
        settings.theme = t[0]; applySettings(); themes.querySelectorAll('button').forEach(function (b) { b.classList.remove('on'); }); this.classList.add('on');
      } }, [h('i', { style: 'background:' + t[1] }), h('i', { style: 'background:' + t[2] }), h('i', { style: 'background:' + t[2] }), h('i', { style: 'background:' + t[1] })]));
    });
    var m = modal(h('div', { class: 'dialog' }, [h('div', { class: 'hd' }, [h('h3', { text: 'Settings', style: 'font-size:20px' })]),
      h('div', { class: 'bd' }, [h('div', { class: 'setting' }, [h('span', { text: 'Board' }), themes]),
        toggle('Sounds', 'sound'), toggle('Show legal moves', 'legal', function () { board.setHighlights({}); }), toggle('Coordinates', 'coords'),
        toggle('Always promote to queen', 'autoQueen'),
        choice('Piece animation', 'anim', [['off', 'Off'], ['fast', 'Fast'], ['normal', 'Normal'], ['slow', 'Slow']]),
        choice('Review depth', 'depth', [['quick', 'Quick'], ['standard', 'Standard'], ['deep', 'Deep']]),
        me() ? h('div', { class: 'setting' }, [h('span', { text: me().kind === 'guest' ? 'Playing as a guest' : 'Signed in as ' + me().username }),
          h('button', { class: 'btn small', onclick: function () { m.remove(); signOut(); } }, [me().kind === 'guest' ? 'Sign in' : 'Sign out'])]) : null,
        h('div', { class: 'row', style: 'margin-top:14px' }, [h('button', { class: 'btn block', onclick: function () { m.remove(); } }, ['Done'])])])]));
  }

  /* ======================= sign-in and accounts ===================== */
  var LOGO = '<svg viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M12 2.5l2.2 4.4 4.8.7-3.5 3.4.8 4.8L12 13.5l-4.3 2.3.8-4.8L5 7.6l4.8-.7z"/><rect x="6" y="17.5" width="12" height="4" rx="1.2"/></svg>';
  function showAuth(notice) {
    var old = $('authScreen');
    if (old) old.remove();
    document.body.classList.add('locked');
    var cloud = accounts.mode === 'cloud';
    var mode = !cloud && !accounts.deviceUsernames().length ? 'signup' : 'signin';
    function resetForm() {
      card.innerHTML = '';
      card.appendChild(h('div', { class: 'auth-brand' }, [h('span', { class: 'logo', html: LOGO }), h('span', { text: 'Arbiter' })]));
      card.appendChild(h('h1', { id: 'authTitle', text: 'Reset your password' }));
      card.appendChild(h('p', { class: 'auth-sub', text: 'Enter the email you signed up with and we will send you a link to choose a new password.' }));
      var form = h('form', { class: 'auth-form', novalidate: true });
      var email = field('Email', { type: 'email', name: 'email', autocomplete: 'email', autocapitalize: 'none' });
      var err = h('div', { class: 'auth-error', role: 'alert' });
      var submit = h('button', { class: 'btn primary block', type: 'submit' }, ['Send reset link']);
      form.appendChild(email.wrap); form.appendChild(err); form.appendChild(submit);
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (submit.disabled) return;
        err.textContent = ''; submit.disabled = true; submit.textContent = 'Sending…';
        accounts.requestPasswordReset(email.input.value).then(function () {
          mode = 'signin';
          render('If ' + email.input.value.trim() + ' has an account, a reset link is on its way. Open it on this device.');
        }, function (failure) { err.textContent = failure.message; submit.disabled = false; submit.textContent = 'Send reset link'; });
      });
      card.appendChild(form);
      card.appendChild(h('button', { class: 'auth-link', type: 'button', onclick: function () { render(); } }, ['Back to sign in']));
      setTimeout(function () { email.input.focus({ preventScroll: true }); }, 30);
    }
    var card = h('div', { class: 'auth-card' });
    var screen = h('div', { class: 'auth', id: 'authScreen', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'authTitle' }, [card]);
    function field(label, attrs) {
      var input = h('input', attrs);
      return { input: input, wrap: h('label', { class: 'field' }, [h('span', { text: label }), input]) };
    }
    function render(message) {
      card.innerHTML = '';
      card.appendChild(h('div', { class: 'auth-brand' }, [h('span', { class: 'logo', html: LOGO }), h('span', { text: 'Arbiter' })]));
      card.appendChild(h('h1', { id: 'authTitle', text: mode === 'signin' ? 'Welcome back' : 'Create your account' }));
      card.appendChild(h('p', { class: 'auth-sub', text: mode === 'signin' ? 'Sign in to pick up your rating, games and progress.' : 'Your rating, games and progress are kept in your account.' }));
      var tabs = h('div', { class: 'auth-tabs', role: 'tablist' });
      [['signin', 'Sign in'], ['signup', 'Create account']].forEach(function (t) {
        tabs.appendChild(h('button', { type: 'button', role: 'tab', 'aria-selected': String(mode === t[0]), class: mode === t[0] ? 'on' : '', onclick: function () { mode = t[0]; render(); } }, [t[1]]));
      });
      card.appendChild(tabs);
      if (message) card.appendChild(h('div', { class: 'auth-info', role: 'status', text: message }));
      var form = h('form', { class: 'auth-form', novalidate: true }), user, email = null, pass, keep = null;
      if (mode === 'signup') {
        user = field('Username', { type: 'text', name: 'username', autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', maxlength: 20 });
        form.appendChild(user.wrap);
        if (cloud) { email = field('Email', { type: 'email', name: 'email', autocomplete: 'email', autocapitalize: 'none' }); form.appendChild(email.wrap); }
        pass = field('Password', { type: 'password', name: 'password', autocomplete: 'new-password', minlength: ACC.MIN_PASSWORD });
        form.appendChild(pass.wrap);
        var legacy = accounts.legacySummary();
        if (legacy) {
          keep = h('input', { type: 'checkbox', checked: true });
          var what = [];
          if (legacy.ratedGames) what.push('rating ' + legacy.rating);
          if (legacy.games) what.push(legacy.games + ' saved game' + (legacy.games === 1 ? '' : 's'));
          form.appendChild(h('label', { class: 'check' }, [keep, h('span', { text: 'Move the progress already in this browser into this account (' + what.join(', ') + ')' })]));
        }
      } else {
        user = field(cloud ? 'Email' : 'Username', cloud ? { type: 'email', name: 'email', autocomplete: 'email', autocapitalize: 'none' }
          : { type: 'text', name: 'username', autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' });
        pass = field('Password', { type: 'password', name: 'password', autocomplete: 'current-password' });
        form.appendChild(user.wrap); form.appendChild(pass.wrap);
        if (cloud) form.appendChild(h('button', { class: 'auth-link right', type: 'button', onclick: resetForm }, ['Forgot password?']));
      }
      var err = h('div', { class: 'auth-error', role: 'alert' });
      var label = mode === 'signin' ? 'Sign in' : 'Create account';
      var submit = h('button', { class: 'btn primary block', type: 'submit' }, [label]);
      form.appendChild(err); form.appendChild(submit);
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (submit.disabled) return;
        err.textContent = ''; submit.disabled = true; submit.textContent = mode === 'signin' ? 'Signing in…' : 'Creating account…';
        var job = mode === 'signin' ? accounts.signIn({ login: user.input.value.trim(), password: pass.input.value })
          : accounts.signUp({ username: user.input.value.trim(), email: email ? email.input.value.trim() : null, password: pass.input.value, keepExisting: !!(keep && keep.checked) });
        job.then(function (res) {
          if (res && res.confirm) { mode = 'signin'; render('Almost done: open the link we sent to ' + res.email + ', then sign in here.'); return; }
          enterAccount(true);
        }, function (failure) {
          err.textContent = failure && failure.message ? failure.message : 'Something went wrong. Try again.';
          submit.disabled = false; submit.textContent = label;
        });
      });
      card.appendChild(form);
      card.appendChild(h('div', { class: 'auth-or' }, [h('span', { text: 'or' })]));
      card.appendChild(h('button', { class: 'btn ghost block', type: 'button', onclick: function () { accounts.signInGuest(); enterAccount(true); } }, ['Play as a guest']));
      card.appendChild(h('p', { class: 'auth-note', text: (cloud ? '' : 'Accounts are kept in this browser, on this device. ') + 'Guest games and ratings are not saved.' }));
      setTimeout(function () { if (document.activeElement === document.body || !card.contains(document.activeElement)) user.input.focus({ preventScroll: true }); }, 30);
    }
    render(notice);
    document.body.appendChild(screen);
  }
  // Load the signed-in account's data and show the app.
  function enterAccount(fresh) {
    var auth = $('authScreen');
    if (auth) auth.remove();
    document.body.classList.remove('locked');
    stopEngines();
    clearInterval(clockTimer);
    game = null; live = null; view = 0;
    loadUserData();
    board.userArrows = []; board.userMarks = {};
    board.setEngineArrows([]); board.setBadge(-1);
    board.setOrientation('w');
    board.setPosition(START_FEN, false);
    renderRatingChip();
    renderPlayers();
    if (!resumeCurrent()) setView('play');
    var u = me();
    if (fresh && u) toast(u.kind === 'guest' ? 'Playing as a guest' : 'Signed in as ' + u.username);
    if (u && u.kind === 'cloud') syncCloud();
  }
  function newPasswordDialog() {
    var input = h('input', { type: 'password', autocomplete: 'new-password', minlength: ACC.MIN_PASSWORD, 'aria-label': 'New password' });
    var err = h('div', { class: 'auth-error', role: 'alert' });
    var saveBtn = h('button', { class: 'btn primary', style: 'font-size:16px;padding:11px' }, ['Save password']);
    var m = modal(h('div', { class: 'dialog' }, [h('div', { class: 'hd' }, [h('h3', { text: 'Choose a new password', style: 'font-size:20px' })]),
      h('div', { class: 'bd' }, [h('label', { class: 'field' }, [h('span', { text: 'New password' }), input]), err,
        h('div', { class: 'row' }, [h('button', { class: 'btn', onclick: function () { m.remove(); } }, ['Later']), saveBtn])])]));
    saveBtn.onclick = function () {
      err.textContent = ''; saveBtn.disabled = true;
      accounts.updatePassword(input.value).then(function () { m.remove(); toast('Password changed'); },
        function (failure) { err.textContent = failure.message; saveBtn.disabled = false; });
    };
    input.focus();
  }
  function signOut() {
    var u = me();
    stopEngines();
    clearInterval(clockTimer);
    clearTimeout(syncTimer);
    var flush = u && u.kind === 'cloud' ? syncCloud() : Promise.resolve();
    flush.then(function () { return accounts.signOut(); }).then(function () {
      game = null; live = null; view = 0;
      loadUserData();
      board.setPosition(START_FEN, false);
      renderRatingChip();
      renderPlayers();
      setView('play');
      showAuth();
    });
  }
  // Cloud accounts: fetch the server's copy, merge it with this browser's,
  // keep the result here and send it back. Merging before every write means a
  // second device with older data cannot overwrite newer games.
  var syncing = null;
  function syncCloud() {
    var u = me();
    if (!u || u.kind !== 'cloud') return Promise.resolve();
    if (syncing) return syncing.then(syncCloud);
    syncing = accounts.pull().then(function (remote) {
      var now = me();
      if (!now || now.id !== u.id) return;
      if (remote) {
        var merged = ACC.mergeData({ profile: profile, games: savedGames }, remote.data, C.validProfile, 40);
        var changed = merged.profile !== profile || merged.games.length !== savedGames.length ||
          merged.games.some(function (g, i) { return g !== savedGames[i]; });
        if (changed) {
          profile = merged.profile; savedGames = merged.games;
          accounts.save('profile', profile); accounts.save('games', savedGames);
          renderRatingChip(); renderPlayers();
          if (currentView === 'profile' || (!game && currentView === 'play')) renderPanel();
        }
      }
      return accounts.push({ version: 1, profile: profile, games: savedGames.map(cloudGame) });
    }).then(null, accountTrouble).then(function () { syncing = null; });
    return syncing;
  }
  function cloudGame(r) {
    // Reviews are re-run when a game is opened; keep only the summary.
    var c = Object.assign({}, r);
    if (r.review) c.review = { complete: false, summary: r.review.summary || null, playedLike: r.review.playedLike || null };
    return c;
  }
  function accountTrouble(e) {
    if (!me()) { showAuth('Your session ended. Sign in again to keep saving your games.'); return; }
    if (e && e.code !== 'network') toast('Account sync failed: ' + e.message);
  }

  /* ============================== misc ============================== */
  function flip() {
    board.setOrientation(other(board.orientation));
    renderPlayers();
    if (game) showPly(view, false);
  }
  function renderRatingChip() {
    var chip = $('ratingChip');
    chip.innerHTML = '';
    chip.appendChild(h('span', { class: 'avatar', text: myInitial(), style: 'background:#7DB34E' }));
    chip.appendChild(document.createTextNode(String(profile.rating) + (profile.games < 10 ? '?' : '')));
    chip.onclick = function () { setView('profile'); };
    chip.style.cursor = 'pointer';
  }

  document.querySelectorAll('.nav button').forEach(function (b) {
    b.addEventListener('click', function () {
      var name = b.dataset.view;
      if (name === 'review' && game && (game.result || game.mode === 'imported') && (!game.review || !game.review.complete) && reviewRun >= 0) { startReview(game); return; }
      setView(name);
    });
  });
  $('brand').addEventListener('click', function () { setView('play'); });
  $('settingsBtn').addEventListener('click', settingsDialog);
  document.addEventListener('keydown', function (e) {
    if (e.target && (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) return;
    if (!game) return;
    if (currentView === 'review' && reviewTab === 'summary' && game.review && game.review.complete && /^(ArrowLeft|ArrowRight|Home|End)$/.test(e.key)) { reviewTab = 'moves'; renderPanel(); }
    if (e.key === 'ArrowLeft') { showPly(view - 1, true); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { showPly(view + 1, true); e.preventDefault(); }
    else if (e.key === 'Home') showPly(0, false);
    else if (e.key === 'End') showPly(game.moves.length, false);
    else if (e.key === 'f') flip();
  });
  // Keep the review graph cursor in step with navigation.
  var baseShowPly = showPly;
  showPly = function (ply, animate) { baseShowPly(ply, animate); if (graphCursor && document.querySelector('.graph')) graphCursor(); };

  /* ============================== start ============================= */
  applySettings();
  board.setPosition(START_FEN, false);
  renderRatingChip();
  renderPlayers();
  setView('play');
  accounts.restore().then(function (user) {
    var link = accounts.linkInfo();
    // Drop the tokens an email link put in the address bar.
    if (link && self.history && self.history.replaceState) self.history.replaceState(null, '', self.location.pathname + self.location.search);
    if (!user) { showAuth(link && link.error); return; }
    enterAccount(false);
    if (link && link.type === 'recovery') newPasswordDialog();
    else if (link && link.type === 'signup') toast('Email confirmed. Welcome, ' + user.username + '!');
  }, function () { showAuth(); });
})();
