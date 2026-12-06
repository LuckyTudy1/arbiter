/* Engine lab: train Arbiter's neural network in this browser.
 * Embedded by tools/sync-browser.js. The work runs in a Web Worker built from
 * ChessCore and LearningCore (training.js), so the board stays usable.
 *
 * A session plays Arbiter against itself with the current network and learns
 * from every game. When the session finishes, or Stop is pressed, the new
 * network plays a test match against the current one. If it scores at least
 * half the points it becomes the network Arbiter plays and analyses with, and
 * its estimated rating moves by the match result. Everything is saved in this
 * browser. */
(function () {
  'use strict';
  var STORAGE = 'arbiter.lab.v2', OLD_STORAGE = 'arbiter.learning.v1';
  var SESSION_POSITIONS = 20000, REPLAY_LIMIT = 10000, MIN_POSITIONS = 600;
  var builtIn = self.ArbiterNet || null;
  var builtInRating = builtIn && builtIn.metadata && typeof builtIn.metadata.rating === 'number' ? builtIn.metadata.rating : 2500;
  var state = fresh(), worker = null, finishing = false, lastProgress = null;

  function fresh() { return { version: 2, model: null, rating: builtInRating, generation: 0, positions: 0, sessions: [], replay: [] }; }
  // The network Arbiter plays with: one kept from training here, else the
  // built-in one (null means the classical evaluation).
  function currentModel() { return state.model || builtIn; }
  // Training starts from it, or with no network at all from a network that
  // begins as an exact copy of the classical evaluation.
  var startNet = null;
  function trainingStart() {
    if (currentModel()) return currentModel();
    if (!startNet) startNet = LearningCore(self.ChessAPI).freshNetwork({ seed: 1 });
    return startNet;
  }
  function baseName() { return builtIn ? (builtIn.metadata && builtIn.metadata.name) || 'the built-in network' : 'the classical evaluation'; }

  var panel = document.createElement('section');
  panel.id = 'learnLab';
  panel.setAttribute('aria-label', 'Engine lab');
  panel.innerHTML =
    '<div class="lab-model"><div class="lab-model-name" id="labName"></div>' +
    '<div class="lab-stats"><div><b id="labRating"></b><span>Estimated rating</span></div>' +
    '<div><b id="labGen"></b><span>Sessions kept</span></div><div><b id="labPositions"></b><span>Positions played here</span></div></div></div>' +
    '<div id="learnStatus" class="lab-status" role="status" aria-live="polite"></div>' +
    '<div class="progress lab-progress" hidden><i id="labBar"></i></div>' +
    '<div class="actions"><button class="btn primary" id="learnStart">Start training</button><button class="btn" id="learnStop" disabled>Stop and save</button></div>' +
    '<div class="section-label">Sessions</div><div id="labHistory" class="lab-history"></div>' +
    '<div class="section-label">Network</div>' +
    '<div class="actions"><button class="btn small" id="learnExport">Export network</button>' +
    '<button class="btn small" id="learnImport">Import</button><button class="btn small ghost" id="learnReset">Reset to built-in</button></div>' +
    '<input id="learnFile" type="file" accept=".json,application/json" hidden>' +
    '<p class="mode-note">Arbiter plays itself with its current network and learns from every game. A session ends after ' +
    SESSION_POSITIONS.toLocaleString() + ' positions, or when you press Stop. The new network then plays a 40-game match against the current one, and is kept only if it scores more than half the points. ' +
    'The rating change comes from that match, allowing for luck, so it is an estimate. Training uses CPU and battery, and is saved in this browser only.</p>';
  ((self.ArbiterUI && self.ArbiterUI.labMount) || document.getElementById('labMount') || document.body).appendChild(panel);
  function el(id) { return panel.querySelector('#' + id); }

  function save() {
    try { localStorage.setItem(STORAGE, JSON.stringify(state)); return true; }
    catch (e) {
      // Out of room: drop the stored positions first, then try again.
      state.replay = [];
      try { localStorage.setItem(STORAGE, JSON.stringify(state)); return true; } catch (e2) { return false; }
    }
  }
  function apply() {
    if (self.ArbiterUI && self.ArbiterUI.setNetwork) self.ArbiterUI.setNetwork(currentModel(), state.rating);
  }
  function validModel(model) {
    var scope = {};
    ChessCore(scope, { ttBits: 10 });
    scope.ChessAPI.loadNetwork(model);
    if (!model || model.format !== 'arbiter-nnue') throw new Error('Not an Arbiter network');
    return model;
  }
  try {
    localStorage.removeItem(OLD_STORAGE);   // the old residual lab: superseded by the built-in network
    var saved = JSON.parse(localStorage.getItem(STORAGE) || 'null');
    if (saved && saved.version === 2) {
      state = Object.assign(fresh(), saved);
      if (state.model) validModel(state.model);
    }
  } catch (error) { state = fresh(); }
  if (state.model) apply();

  function fmt(n) { return Math.round(n).toLocaleString(); }
  function signed(n) { return (n > 0 ? '+' : n < 0 ? '−' : '±') + Math.abs(Math.round(n)); }
  function renderModel() {
    var model = currentModel(), meta = (model && model.metadata) || {};
    el('labName').textContent = !model ? 'Classical evaluation · training adds a network that learns corrections to it'
      : (state.model ? 'Your network · trained from ' + (meta.base || baseName()) : 'Built-in network · ' + (meta.name || 'Arbiter NNUE'));
    el('labRating').textContent = fmt(state.rating);
    el('labGen').textContent = String(state.generation);
    el('labPositions').textContent = fmt(state.positions);
    el('learnExport').disabled = !model || !!worker;
    el('learnReset').textContent = builtIn ? 'Reset to built-in' : 'Reset';
    var list = el('labHistory');
    list.innerHTML = '';
    if (!state.sessions.length) { list.innerHTML = '<div class="lab-empty">No sessions yet.</div>'; return; }
    state.sessions.slice(-8).reverse().forEach(function (s) {
      var row = document.createElement('div');
      row.className = 'lab-session' + (s.kept ? ' kept' : '');
      var date = new Date(s.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      var match = s.match ? s.match.wins + '–' + s.match.draws + '–' + s.match.losses + ' · ' + signed(s.match.elo) + ' Elo (±' + s.match.margin + ')' : '';
      row.innerHTML = '<span class="d"></span><span class="t"></span><span class="m"></span>';
      row.querySelector('.d').textContent = date;
      row.querySelector('.t').textContent = (s.kept ? 'Kept · ' : 'Not kept · ') + fmt(s.positions) + ' positions';
      row.querySelector('.m').textContent = match;
      list.appendChild(row);
    });
  }
  function status(text, fraction) {
    el('learnStatus').textContent = text;
    var bar = panel.querySelector('.lab-progress');
    bar.hidden = fraction == null;
    if (fraction != null) el('labBar').style.width = Math.round(Math.max(0, Math.min(1, fraction)) * 100) + '%';
  }
  function controls(running) {
    el('learnStart').disabled = running;
    el('learnStop').disabled = !running || finishing;
    el('learnImport').disabled = running;
    el('learnReset').disabled = running;
  }
  function idleText() {
    return 'Ready. Press Start training to improve ' + (currentModel() ? 'the network.' : 'on the classical evaluation.');
  }
  renderModel();
  status(idleText());

  /* ---------------- worker ---------------- */
  function workerMain() {
    var A = self.ChessAPI, MATCH_PAIRS = 20;
    function make() { var scope = {}; ChessCore(scope, { ttBits: 16 }); return scope.ChessAPI; }
    var L = LearningCore(A, make);
    var job = null, stopRequested = false;
    function post(msg) { self.postMessage(msg); }
    self.onmessage = function (event) {
      var d = event.data;
      if (d.cmd === 'start') start(d);
      else if (d.cmd === 'stop') stopRequested = true;
    };
    function parse(line) {
      var parts = line.split('|');
      return { fen: parts[0], score: +parts[1], result: +parts[2] };
    }
    function start(d) {
      A.loadNetwork(d.model);
      job = { champion: d.champion === undefined ? d.model : d.champion, target: d.target, positions: [], games: 0, learned: 0, loss: null,
        trainer: L.Trainer(d.model), rng: L.createRNG(d.seed), started: Date.now(), replay: (d.replay || []).map(parse) };
      setTimeout(loop, 0);
    }
    function loop() {
      if (stopRequested || job.positions.length >= job.target) { finish(); return; }
      var game = L.selfPlayGame(A, job.rng, { softNodes: 3000, hardNodes: 12000 });
      job.games++;
      Array.prototype.push.apply(job.positions, game.positions);
      // Learn from each new batch of positions as the session goes.
      if (job.positions.length - job.learned >= 4000) {
        var chunk = job.positions.slice(job.learned);
        job.learned = job.positions.length;
        post({ type: 'progress', phase: 'learning', games: job.games, positions: job.positions.length, target: job.target });
        var r = job.trainer.train(job.trainer.prepare(chunk), { epochs: 1, learningRate: 0.0002, batchSize: 512, seed: job.games });
        job.loss = r.loss;
        // Keep the playing network in step, so later games use what was learned.
        A.loadNetwork(job.trainer.model());
      }
      var seconds = (Date.now() - job.started) / 1000;
      post({ type: 'progress', phase: 'selfplay', games: job.games, positions: job.positions.length, target: job.target,
        rate: job.positions.length / Math.max(1, seconds), loss: job.loss });
      setTimeout(loop, 0);
    }
    function finish() {
      var fresh = job.positions;
      if (fresh.length < 600) { post({ type: 'done', kept: false, positions: fresh.length, tooFew: true }); return; }
      // Two more passes over this session's positions and the saved ones
      // from earlier sessions.
      var mix = fresh.concat(job.replay);
      post({ type: 'progress', phase: 'learning', games: job.games, positions: fresh.length, target: job.target });
      job.trainer.train(job.trainer.prepare(mix), { epochs: 2, learningRate: 0.0002, batchSize: 512, seed: job.games });
      var candidate = job.trainer.model({ session: Date.now() });
      post({ type: 'progress', phase: 'testing', games: 0, total: 2 * MATCH_PAIRS });
      var match = L.playMatch(candidate, job.champion, { pairs: MATCH_PAIRS, softNodes: 1500, hardNodes: 6000, seed: job.games },
        function (p) { post({ type: 'progress', phase: 'testing', games: p.games, total: p.total, wins: p.wins, draws: p.draws, losses: p.losses }); });
      post({ type: 'done', candidate: candidate, match: match, kept: match.score > 0.5, positions: fresh.length,
        lines: fresh.slice(-10000).map(function (p) { return p.fen + '|' + p.score + '|' + p.result; }) });
    }
  }

  function progressText(p) {
    if (p.phase === 'selfplay') return 'Playing itself · game ' + p.games + ' · ' + fmt(p.positions) + ' of ' + fmt(p.target) + ' positions' +
      (p.rate ? ' · ' + p.rate.toFixed(0) + '/s' : '') + (p.loss != null ? '\nLearning: error ' + p.loss.toFixed(5) : '\nLearning starts after 4,000 positions');
    if (p.phase === 'learning') return 'Learning from ' + fmt(p.positions) + ' positions…';
    if (p.phase === 'testing') return 'Testing the new network against the current one · game ' + p.games + ' of ' + p.total +
      (p.wins != null ? '\nNew network: ' + p.wins + ' wins, ' + p.draws + ' draws, ' + p.losses + ' losses' : '');
    return '';
  }
  function progressFraction(p) {
    if (p.phase === 'selfplay' || p.phase === 'learning') return p.positions / p.target;
    if (p.phase === 'testing') return p.total ? p.games / p.total : 0;
    return null;
  }

  el('learnStart').onclick = function () {
    if (worker) return;
    var url;
    try {
      var source = 'var ChessCore = ' + ChessCore.toString() + ';\nChessCore(undefined, { ttBits: 18 });\n' + LearningCore.toString() + '\n(' + workerMain.toString() + ')();';
      url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
    } catch (error) {
      if (url) URL.revokeObjectURL(url);
      worker = null;
      status('Training needs Web Worker support in this browser: ' + error.message);
      return;
    }
    finishing = false;
    controls(true);
    status('Starting…', 0);
    worker.onmessage = function (event) {
      var d = event.data;
      if (d.type === 'progress') { lastProgress = d; if (d.phase === 'testing') { finishing = true; controls(true); } status(progressText(d), progressFraction(d)); }
      else if (d.type === 'done') done(d);
    };
    worker.onerror = function (event) { end(); status('Training stopped with an error: ' + (event.message || 'the worker failed') + '. Nothing was changed.'); };
    worker.postMessage({ cmd: 'start', model: trainingStart(), champion: currentModel(), target: SESSION_POSITIONS, seed: Date.now() >>> 0, replay: state.replay });
  };
  el('learnStop').onclick = function () {
    if (!worker || finishing) return;
    finishing = true;
    controls(true);
    worker.postMessage({ cmd: 'stop' });
    status((lastProgress ? progressText(lastProgress) + '\n' : '') + 'Stopping: finishing this game, then learning and testing…');
  };
  function end() {
    if (worker) worker.terminate();
    worker = null; finishing = false;
    controls(false);
  }
  function done(d) {
    end();
    if (d.tooFew) { status('Stopped after ' + fmt(d.positions) + ' positions. At least ' + fmt(MIN_POSITIONS) + ' are needed to learn anything, so nothing was changed.'); return; }
    var m = d.match, change = 0;
    if (d.kept) {
      // A 40-game match is noisy, so the measured difference is shrunk toward
      // zero by how uncertain it is (most sessions change the strength by a few
      // tens of points at most), and capped at 50 points a session.
      var sd = Math.max(1, m.margin / 1.96), shrink = 30 * 30 / (30 * 30 + sd * sd);
      change = Math.max(0, Math.min(50, Math.round(m.elo * shrink)));
      state.model = d.candidate;
      state.model.metadata = Object.assign({}, state.model.metadata, { base: (state.model.metadata && state.model.metadata.base) || baseName() });
      state.rating += change;
      state.generation++;
    }
    state.positions += d.positions;
    state.replay = state.replay.concat(d.lines || []).slice(-REPLAY_LIMIT);
    state.sessions.push({ date: Date.now(), positions: d.positions, kept: d.kept, match: m, rating: state.rating, change: change });
    state.sessions = state.sessions.slice(-50);
    var stored = save();
    if (d.kept) apply();
    renderModel();
    status((d.kept ? 'New network kept. It scored ' + Math.round(m.score * 100) + '% against the previous one (' + m.wins + ' wins, ' + m.draws + ' draws, ' + m.losses + ' losses).\n' +
      'Estimated rating ' + signed(change) + ' → ' + fmt(state.rating) + '. Arbiter now plays and analyses with it.'
      : 'The new network scored ' + Math.round(m.score * 100) + '% (' + m.wins + ' wins, ' + m.draws + ' draws, ' + m.losses + ' losses), so the current one was kept.\n' +
      'The positions from this session are saved and will be used again next time.') +
      (stored ? '' : '\nThis browser has no room to save the network. Export it to keep it.'));
  }

  /* ---------------- export, import, reset ---------------- */
  function download(value, name) {
    var url = URL.createObjectURL(new Blob([JSON.stringify(value)], { type: 'application/json' }));
    var link = document.createElement('a');
    link.href = url; link.download = name; link.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  el('learnExport').onclick = function () {
    var model = currentModel();
    if (!model) return;
    var copy = JSON.parse(JSON.stringify(model));
    copy.metadata = Object.assign({}, copy.metadata, { rating: state.rating });
    download(copy, 'arbiter-network.json');
  };
  el('learnImport').onclick = function () { el('learnFile').click(); };
  el('learnFile').onchange = function () {
    var file = this.files[0];
    this.value = '';
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) { status('Import failed: the file is larger than 20 MB.'); return; }
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var model = validModel(JSON.parse(reader.result));
        state.model = model;
        if (model.metadata && typeof model.metadata.rating === 'number') state.rating = model.metadata.rating;
        save(); apply(); renderModel();
        status('Imported network loaded. Arbiter now plays and analyses with it.');
      } catch (error) { status('Import failed: ' + error.message); }
    };
    reader.onerror = function () { status('Import failed: the file could not be read.'); };
    reader.readAsText(file);
  };
  el('learnReset').onclick = function () {
    if (!confirm((builtIn ? 'Go back to the built-in network?' : 'Go back to the classical evaluation?') + ' Networks trained in this browser will be deleted.')) return;
    state = fresh();
    save(); apply(); renderModel();
    status(builtIn ? 'Back to the built-in network.' : 'Back to the classical evaluation.');
  };
})();
