/* Arbiter engine client: runs searches in a Web Worker with its own engine
 * instance. A search cannot be interrupted from outside a worker without
 * cross-origin isolation, so cancel() terminates the worker and starts a fresh
 * one; results from a cancelled job are never delivered. Without Worker support
 * the client searches on the calling thread. */
(function (root) {
  'use strict';

  function workerBody() {
    var A = self.ChessAPI;
    function uci(m) {
      if (!m) return null;
      return A.sqToAlg(A.mFrom(m)) + A.sqToAlg(A.mTo(m)) + (A.mPromo(m) ? ' pnbrqk'[A.mPromo(m)] : '');
    }
    function build(fen, moves) {
      var p = new A.Position(fen);
      for (var i = 0; i < moves.length; i++) {
        var legal = p.legalMoves(), found = 0;
        for (var j = 0; j < legal.length; j++) if (uci(legal[j]) === moves[i]) { found = legal[j]; break; }
        if (!found) throw new Error('Illegal move in search request: ' + moves[i]);
        p.makeMove(found);
      }
      return p;
    }
    function movesOf(p, tokens) {
      var legal = p.legalMoves();
      return (tokens || []).map(function (token) {
        for (var j = 0; j < legal.length; j++) if (uci(legal[j]) === token) return legal[j];
        return 0;
      });
    }
    self.onmessage = function (event) {
      var d = event.data;
      try {
        if (d.cmd === 'ping') { self.postMessage({ type: 'pong' }); return; }
        if (d.cmd === 'model') { A.loadNetwork(d.model); return; }
        if (d.cmd === 'newgame') { A.clearTT(); return; }
        if (d.cmd !== 'search') return;
        var p = build(d.fen, d.moves), lastPv = [];
        var onInfo = function (info) {
          lastPv = info.pv.map(uci);
          self.postMessage({ type: 'info', id: d.id, depth: info.depth, score: info.score, nodes: info.nodes, time: info.time, pv: lastPv });
        };
        var res = d.cfg ? A.chooseMove(p, d.cfg, onInfo) : A.think(p, { maxDepth: d.depth || 64, moveTime: d.time || 1000, onInfo: onInfo, excludeMoves: movesOf(p, d.exclude) });
        var list = (res.list || []).slice(0, 8).map(function (item) { return { move: uci(item.move), score: item.score }; });
        self.postMessage({ type: 'result', id: d.id, best: uci(res.best), score: res.score, depth: res.depth,
          nodes: res.nodes, time: res.time, book: !!res.book, list: list, pv: lastPv });
      } catch (error) {
        self.postMessage({ type: 'error', id: d.id, message: error.message });
      }
    };
  }

  function EngineClient(options) {
    this.options = options || {};
    this.worker = null;
    this.job = null;
    this.nextId = 1;
    this.model = null;
    this.local = !this.options.forceLocal ? null : this.options.localApi;
    this.start();
  }

  EngineClient.prototype.source = function () {
    var ttBits = this.options.ttBits || 19;
    return '(' + this.options.coreSource + ')(undefined, { ttBits: ' + ttBits + ' });\n(' + workerBody.toString() + ')();';
  };

  EngineClient.prototype.start = function () {
    var self = this, WorkerType = this.options.Worker || (typeof Worker !== 'undefined' ? Worker : null);
    if (this.local || !WorkerType || !this.options.coreSource) { this.useLocal(); return; }
    try {
      var url = null, worker;
      if (this.options.createUrl) url = this.options.createUrl(this.source());
      worker = new WorkerType(url || this.source());
      if (url && this.options.revokeUrl) this.options.revokeUrl(url);
      this.worker = worker;
      worker.onmessage = function (event) { if (self.worker === worker) self.receive(event.data); };
      worker.onerror = function () { if (self.worker === worker) self.fail('Engine worker failed'); };
      // A blob worker can be blocked (for example on file:// pages); prove it answers.
      this.probe = this.options.setTimeout ? this.options.setTimeout(function () {
        if (self.worker === worker && !self.alive) self.fail('Engine worker did not start');
      }, this.options.probeMs || 2500) : null;
      this.alive = false;
      worker.postMessage({ cmd: 'ping' });
      if (this.model !== null) worker.postMessage({ cmd: 'model', model: this.model });
    } catch (error) { this.useLocal(); }
  };

  EngineClient.prototype.useLocal = function () {
    this.worker = null;
    this.local = this.options.localApi || null;
  };

  EngineClient.prototype.fail = function (message) {
    if (this.worker) { try { this.worker.terminate(); } catch (e) { /* already gone */ } }
    this.worker = null;
    this.useLocal();
    // Re-run the interrupted job locally so callers still get an answer.
    var job = this.job;
    this.job = null;
    if (job) this.run(job);
    if (this.options.onFallback) this.options.onFallback(message);
  };

  EngineClient.prototype.receive = function (data) {
    if (data.type === 'pong') { this.alive = true; if (this.probe && this.options.clearTimeout) this.options.clearTimeout(this.probe); return; }
    var job = this.job;
    if (!job || data.id !== job.id) return;          // stale: cancelled or superseded
    if (data.type === 'info') { if (job.onInfo) job.onInfo(data); return; }
    this.job = null;
    if (data.type === 'result') job.resolve(data);
    else job.reject(new Error(data.message || 'Engine error'));
  };

  EngineClient.prototype.setModel = function (model) {
    this.model = model;
    if (this.worker) this.worker.postMessage({ cmd: 'model', model: model });
    else if (this.local && this.local.loadNetwork) this.local.loadNetwork(model);
  };

  EngineClient.prototype.newGame = function () {
    if (this.worker) this.worker.postMessage({ cmd: 'newgame' });
  };

  // request: { fen, moves: [uci], cfg } for a bot move, or { fen, moves, depth, time } to analyse.
  EngineClient.prototype.search = function (request, onInfo) {
    var self = this;
    if (this.job) this.cancel();
    return new Promise(function (resolve, reject) {
      self.run({ id: self.nextId++, request: request, onInfo: onInfo, resolve: resolve, reject: reject });
    });
  };

  EngineClient.prototype.run = function (job) {
    this.job = job;
    var r = job.request;
    if (this.worker) {
      this.worker.postMessage({ cmd: 'search', id: job.id, fen: r.fen, moves: r.moves, cfg: r.cfg || null, depth: r.depth, time: r.time, exclude: r.exclude || null });
      return;
    }
    var self = this, delay = this.options.setTimeout || function (fn) { fn(); };
    delay(function () {
      if (self.job !== job) return;
      try { self.receive(runLocalSearch(self.local, job)); }
      catch (error) { self.receive({ type: 'error', id: job.id, message: error.message }); }
    }, 0);
  };

  EngineClient.prototype.busy = function () { return !!this.job; };

  // Abandon the running job: its promise never settles and its messages are ignored.
  EngineClient.prototype.cancel = function () {
    if (!this.job) return;
    this.job = null;
    if (this.worker) {
      try { this.worker.terminate(); } catch (e) { /* already gone */ }
      this.worker = null;
      this.start();
    }
  };

  EngineClient.prototype.destroy = function () {
    this.job = null;
    if (this.worker) { try { this.worker.terminate(); } catch (e) { /* already gone */ } }
    this.worker = null;
  };

  function runLocalSearch(A, job) {
    if (!A) throw new Error('No engine available');
    var r = job.request;
    function uci(m) { return m ? A.sqToAlg(A.mFrom(m)) + A.sqToAlg(A.mTo(m)) + (A.mPromo(m) ? ' pnbrqk'[A.mPromo(m)] : '') : null; }
    var p = new A.Position(r.fen);
    r.moves.forEach(function (token) {
      var legal = p.legalMoves();
      for (var j = 0; j < legal.length; j++) if (uci(legal[j]) === token) { p.makeMove(legal[j]); return; }
      throw new Error('Illegal move in search request: ' + token);
    });
    var pv = [];
    var onInfo = function (info) { pv = info.pv.map(uci); };
    var excludeMoves = (r.exclude || []).map(function (token) {
      var legal = p.legalMoves();
      for (var j = 0; j < legal.length; j++) if (uci(legal[j]) === token) return legal[j];
      return 0;
    });
    var res = r.cfg ? A.chooseMove(p, r.cfg, onInfo) : A.think(p, { maxDepth: r.depth || 64, moveTime: r.time || 1000, onInfo: onInfo, excludeMoves: excludeMoves });
    return { type: 'result', id: job.id, best: uci(res.best), score: res.score, depth: res.depth, nodes: res.nodes, time: res.time,
      book: !!res.book, list: (res.list || []).slice(0, 8).map(function (item) { return { move: uci(item.move), score: item.score }; }), pv: pv };
  }

  var api = { EngineClient: EngineClient, workerBody: workerBody };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ArbiterEngineClient = api;
})(typeof self !== 'undefined' ? self : this);
