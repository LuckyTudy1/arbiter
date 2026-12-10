/* Engine lab: train Arbiter's neural network in this browser.
 * Embedded by tools/sync-browser.js. The work runs in a Web Worker built from
 * ChessCore and LearningCore (training.js), so the board stays usable.
 *
 * A session plays Arbiter against itself with the current network and learns
 * from every game except every tenth, which is held back. When the session
 * finishes, or Stop is pressed, the new network must predict the held-back
 * games better than the current evaluation and then show it is stronger in a
 * test match at equal thinking time (LearningCore.finishSession). Only then
 * does it become the network Arbiter plays and analyses with, and its
 * estimated rating moves by the match result. Everything is saved in this
 * browser. */
(function () {
  'use strict';
  var STORAGE = 'arbiter.lab.v2', OLD_STORAGE = 'arbiter.learning.v1', VERSION = 3;
  var SESSION_POSITIONS = 20000, REPLAY_LIMIT = 20000, MIN_POSITIONS = 600;
  var builtIn = self.ArbiterNet || null;
  var builtInRating = builtIn && builtIn.metadata && typeof builtIn.metadata.rating === 'number' ? builtIn.metadata.rating : 2500;
  var state = fresh(), worker = null, finishing = false, lastProgress = null;

  function fresh() { return { version: VERSION, model: null, rating: builtInRating, generation: 0, positions: 0, sessions: [], replay: [] }; }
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
    '<p class="mode-note">Arbiter plays itself with its current network and learns from its games. A session ends after ' +
    SESSION_POSITIONS.toLocaleString() + ' positions, or when you press Stop. Every tenth game is held back: the new network must predict those games better than the current evaluation, ' +
    'then show it is stronger in a test match where both sides get the same thinking time. The match stops as soon as the result is clear. Only then is the network kept and the rating raised, allowing for luck. ' +
    'Arbiter\u2019s own evaluation is already fitted to about 430,000 positions, and a network slows the search down, so most sessions will not find a stronger network. ' +
    'Their positions are saved and used again in later sessions. Training uses CPU and battery, and is saved in this browser only.</p>';
  ((self.ArbiterUI && self.ArbiterUI.labMount) || document.getElementById('labMount') || document.body).appendChild(panel);
  function el(id) { return panel.querySelector('#' + id); }

  function save() {
    // Out of room: keep fewer of the stored positions (the newest), then none.
    for (;;) {
      try { localStorage.setItem(STORAGE, JSON.stringify(state)); return true; }
      catch (e) {
        if (!state.replay.length) return false;
        state.replay = state.replay.length > 1000 ? state.replay.slice(-Math.floor(state.replay.length / 2)) : [];
      }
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
  var notice = null;
  try {
    localStorage.removeItem(OLD_STORAGE);   // the old residual lab: superseded by the built-in network
    var saved = JSON.parse(localStorage.getItem(STORAGE) || 'null');
    if (saved && saved.version === 2) {
      // Version 2 kept a network after a 40-game match at equal nodes that it
      // only had to win by a point. Tested at equal time, such networks play
      // weaker than the classical evaluation (the network slows the search),
      // so the network and its rating are dropped. The positions are kept.
      state = Object.assign(fresh(), { positions: saved.positions || 0, replay: saved.replay || [],
        sessions: (saved.sessions || []).map(function (x) { return x.kept ? Object.assign({}, x, { kept: false, dropped: true }) : x; }) });
      if (saved.model) notice = 'Earlier versions of the Lab kept networks after a short test match that ignored thinking time. Tested at equal time, ' +
        'they play weaker than Arbiter\u2019s own evaluation, so Arbiter has gone back to it. Your saved positions are kept for training.';
      save();
    } else if (saved && saved.version === VERSION) {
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
      var match = s.match ? s.match.wins + '–' + s.match.draws + '–' + s.match.losses + ' · ' + signed(s.match.elo) + ' Elo (±' + s.match.margin + ')'
        : s.reason ? s.reason : '';
      row.innerHTML = '<span class="d"></span><span class="t"></span><span class="m"></span>';
      row.querySelector('.d').textContent = date;
      row.querySelector('.t').textContent = (s.kept ? 'Kept · ' : s.dropped ? 'Kept, later dropped · ' : 'Not kept · ') + fmt(s.positions) + ' positions';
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
  status(notice || idleText());

  /* ---------------- worker ---------------- */
  function workerMain() {
    var A = self.ChessAPI;
    // Test match: at most 40 pairs at equal thinking time, stopping once the
    // results show the new network is about 40 Elo stronger, or not stronger.
    // A network no stronger than the current one is kept about 3% of the time,
    // one 100 Elo stronger about 85%.
    var MATCH = { pairs: 40, softNodes: 2000, hardNodes: 8000, sprt: { elo0: 0, elo1: 40, alpha: 0.05, beta: 0.1, minPairs: 8 } };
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
      job = { start: d.model, champion: d.champion === undefined ? d.model : d.champion, target: d.target, positions: [], heldOut: [], games: 0, learned: 0, loss: null,
        trainer: L.Trainer(d.model), rng: L.createRNG(d.seed), seed: d.seed, started: Date.now(), replay: (d.replay || []).map(parse) };
      setTimeout(loop, 0);
    }
    function total() { return job.positions.length + job.heldOut.length; }
    function loop() {
      if (stopRequested || total() >= job.target) { finish(); return; }
      var game = L.selfPlayGame(A, job.rng, { softNodes: 3000, hardNodes: 12000 });
      job.games++;
      // Games 3, 13, 23, ... are held back to check what was learned.
      Array.prototype.push.apply(job.games % 10 === 3 ? job.heldOut : job.positions, game.positions);
      // Learn from each new batch of positions as the session goes.
      if (job.positions.length - job.learned >= 4000) {
        var chunk = job.positions.slice(job.learned);
        job.learned = job.positions.length;
        post({ type: 'progress', phase: 'learning', games: job.games, positions: total(), target: job.target });
        var r = job.trainer.train(job.trainer.prepare(chunk), { epochs: 1, learningRate: 0.0002, batchSize: 512, seed: job.games });
        job.loss = r.loss;
        // Keep the playing network in step, so later games use what was learned.
        A.loadNetwork(job.trainer.model());
      }
      var seconds = (Date.now() - job.started) / 1000;
      post({ type: 'progress', phase: 'selfplay', games: job.games, positions: total(), target: job.target,
        rate: total() / Math.max(1, seconds), loss: job.loss });
      setTimeout(loop, 0);
    }
    function finish() {
      var count = total(), lines = job.positions.concat(job.heldOut).map(function (p) { return p.fen + '|' + p.score + '|' + p.result; });
      if (count < 600 || job.heldOut.length < 50) { post({ type: 'done', kept: false, positions: count, tooFew: true }); return; }
      var r = L.finishSession({ trainer: job.trainer, start: job.start, champion: job.champion, fresh: job.positions, heldOut: job.heldOut,
        replay: job.replay, seed: job.games, match: Object.assign({ seed: job.games }, MATCH) }, function (p) {
        p.type = 'progress'; p.positions = count; p.target = job.target; post(p);
      });
      post({ type: 'done', candidate: r.kept ? r.candidate : null, match: r.match, kept: r.kept, reason: r.reason,
        loss: r.loss, startLoss: r.startLoss, positions: count, lines: lines });
    }
  }

  function progressText(p) {
    if (p.phase === 'selfplay') return 'Playing itself · game ' + p.games + ' · ' + fmt(p.positions) + ' of ' + fmt(p.target) + ' positions' +
      (p.rate ? ' · ' + p.rate.toFixed(0) + '/s' : '') + (p.loss != null ? '\nLearning: error ' + p.loss.toFixed(5) : '\nLearning starts after 4,000 positions');
    if (p.phase === 'learning') return 'Learning from ' + fmt(p.positions) + ' positions…';
    if (p.phase === 'testing') return 'Testing the new network against the current one at equal thinking time · game ' + p.games + ' of up to ' + p.total +
      (p.wins != null ? '\nNew network: ' + p.wins + ' wins, ' + p.draws + ' draws, ' + p.losses + ' losses. The match stops once the result is clear.' : '');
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
    if (d.tooFew) { status('Stopped after ' + fmt(d.positions) + ' positions. At least ' + fmt(MIN_POSITIONS) + ' positions from at least four games are needed to learn and check anything, so nothing was changed.'); return; }
    var m = d.match, change = 0;
    if (d.kept) {
      // The measured difference is shrunk toward zero by how uncertain it is
      // (most sessions change the strength by a few tens of points at most),
      // and capped at 50 points a session.
      var sd = Math.max(1, m.margin / 1.96), shrink = 30 * 30 / (30 * 30 + sd * sd);
      change = Math.max(0, Math.min(50, Math.round(m.elo * shrink)));
      state.model = d.candidate;
      state.model.metadata = Object.assign({}, state.model.metadata, { base: (state.model.metadata && state.model.metadata.base) || baseName() });
      state.rating += change;
      state.generation++;
    }
    state.positions += d.positions;
    state.replay = state.replay.concat(d.lines || []).slice(-REPLAY_LIMIT);
    state.sessions.push({ date: Date.now(), positions: d.positions, kept: d.kept, match: m, reason: d.kept ? null : d.reason, rating: state.rating, change: change });
    state.sessions = state.sessions.slice(-50);
    var stored = save();
    if (d.kept) apply();
    renderModel();
    var record = m ? m.wins + ' wins, ' + m.draws + ' draws, ' + m.losses + ' losses' : '';
    var text;
    if (d.kept) text = 'New network kept. At equal thinking time it scored ' + Math.round(m.score * 100) + '% against the previous one (' + record + '), enough to show it is stronger.\n' +
      'Estimated rating ' + signed(change) + ' \u2192 ' + fmt(state.rating) + '. Arbiter now plays and analyses with it.';
    else if (!m) text = 'No stronger network this time: what it learned did not predict the held-back games better than the current evaluation, so no test match was needed and nothing was changed.';
    else text = 'No stronger network this time: at equal thinking time it scored ' + Math.round(m.score * 100) + '% (' + record + '), which does not show it is stronger, so the current evaluation was kept.';
    status(text + (d.kept ? '' : '\nThe ' + fmt(d.positions) + ' positions from this session are saved and will be used again next time.') +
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
