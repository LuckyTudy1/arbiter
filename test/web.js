'use strict';
// Browser engine client: worker protocol, cancellation, fallback, and the real
// worker body running against the engine in an isolated context.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const E = require('../arbiter-engine.js');
const { EngineClient } = require('../web/engine-client.js');
const pieces = require('../web/pieces.js');

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const engineSource = fs.readFileSync(path.resolve(__dirname, '../arbiter-engine.js'), 'utf8');
const coreSource = engineSource.slice(engineSource.indexOf('function ChessCore('), engineSource.indexOf('\n\nChessCore.call(globalThis);'));

// A fake Worker that records messages; tests answer on its behalf.
const workers = [];
class FakeWorker {
  constructor(source) { this.source = source; this.sent = []; this.terminated = false; workers.push(this); }
  postMessage(message) { this.sent.push(message); }
  terminate() { this.terminated = true; }
  reply(data) { this.onmessage({ data }); }
}
const timers = [];
const fakeTimers = { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: id => { if (timers[id - 1]) timers[id - 1].cleared = true; } };

async function main() {
  // Worker protocol: ping, model replay after restart, stale results ignored.
  const client = new EngineClient(Object.assign({ coreSource: 'function ChessCore(){}', Worker: FakeWorker, ttBits: 12 }, fakeTimers));
  let w = workers[0];
  assert.deepStrictEqual(w.sent[0], { cmd: 'ping' });
  assert(w.source.includes('ttBits: 12'));
  w.reply({ type: 'pong' });
  client.setModel('model-a');
  assert.deepStrictEqual(w.sent[1], { cmd: 'model', model: 'model-a' });
  let settled = false;
  client.search({ fen: START, moves: ['e2e4'], depth: 3, time: 50 }).then(() => { settled = true; }, () => { settled = true; });
  const first = w.sent[2];
  assert.strictEqual(first.cmd, 'search');
  assert.deepStrictEqual(first.moves, ['e2e4']);
  assert(client.busy());
  client.cancel();
  assert(w.terminated, 'cancel terminates the busy worker');
  assert(!client.busy());
  const old = w;
  w = workers[1];
  assert.deepStrictEqual(w.sent, [{ cmd: 'ping' }, { cmd: 'model', model: 'model-a' }], 'restart re-sends the current model');
  old.reply({ type: 'result', id: first.id, best: 'e7e5' });
  w.reply({ type: 'pong' });
  const infos = [];
  const pending = client.search({ fen: START, moves: [], cfg: { depth: 2 } }, info => infos.push(info.depth));
  const second = w.sent[w.sent.length - 1];
  assert.deepStrictEqual(second.cfg, { depth: 2 });
  w.reply({ type: 'result', id: first.id, best: 'a2a3' });   // stale id: ignored
  w.reply({ type: 'info', id: second.id, depth: 1 });
  w.reply({ type: 'result', id: second.id, best: 'd2d4', score: 12 });
  const result = await pending;
  assert.strictEqual(result.best, 'd2d4');
  assert.deepStrictEqual(infos, [1]);
  await new Promise(r => setImmediate(r));
  assert(!settled, 'a cancelled search never settles');

  // A worker that errors mid-search falls back to the local engine and still answers.
  const local = E.createEngine({ ttBits: 12 });
  let fallbackReason = null;
  const fallback = new EngineClient(Object.assign({ coreSource: 'x', Worker: FakeWorker, localApi: local,
    onFallback: reason => { fallbackReason = reason; } }, { setTimeout: fn => setImmediate(fn), clearTimeout() {} }));
  const fw = workers[workers.length - 1];
  const rescued = fallback.search({ fen: START, moves: ['e2e4', 'e7e5'], depth: 2, time: 100 });
  fw.onerror(new Error('boom'));
  const rescuedResult = await rescued;
  assert.strictEqual(fallbackReason, 'Engine worker failed');
  assert(/^[a-h][1-8][a-h][1-8]$/.test(rescuedResult.best));
  assert(rescuedResult.depth >= 1);

  // A worker that never answers the ping is replaced by the local engine.
  timers.length = 0;
  const silent = new EngineClient(Object.assign({ coreSource: 'x', Worker: FakeWorker, localApi: local }, fakeTimers));
  timers[0].fn();
  assert.strictEqual(silent.worker, null);
  const silentSearch = silent.search({ fen: START, moves: [], depth: 1, time: 50 });
  timers[timers.length - 1].fn();          // local searches are deferred through setTimeout
  const silentResult = await silentSearch;
  assert(silentResult.best);
  const silentExclude = silent.search({ fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', moves: [], depth: 3, time: 500, exclude: ['a1a8'] });
  timers[timers.length - 1].fn();
  const localWithout = await silentExclude;
  assert(localWithout.best && localWithout.best !== 'a1a8', 'the local engine honours exclude too');

  // The real worker body, run in a separate context with its own engine.
  const posted = [];
  // Messages are cloned, as structured clone would, so they compare as plain objects.
  const sandbox = { postMessage: message => posted.push(JSON.parse(JSON.stringify(message))), console };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(new EngineClient({ coreSource, Worker: null }).source(), sandbox);
  sandbox.onmessage({ data: { cmd: 'ping' } });
  assert.deepStrictEqual(posted.shift(), { type: 'pong' });
  sandbox.onmessage({ data: { cmd: 'search', id: 7, fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', moves: [], depth: 4, time: 2000 } });
  const final = posted.pop();
  assert.strictEqual(final.type, 'result');
  assert.strictEqual(final.id, 7);
  assert.strictEqual(final.best, 'a1a8', 'finds the back-rank mate');
  assert(final.score > E.MATE - 10);
  assert(posted.every(m => m.type === 'info' && m.id === 7));
  assert(final.list.length > 1 && final.list[0].move === 'a1a8');
  // Leaving the best move out gives the best other move's own score.
  sandbox.onmessage({ data: { cmd: 'search', id: 10, fen: '6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1', moves: [], depth: 4, time: 2000, exclude: ['a1a8'] } });
  const without = posted.pop();
  posted.length = 0;
  assert.strictEqual(without.id, 10);
  assert.notStrictEqual(without.best, 'a1a8', 'the excluded move is never chosen');
  assert(without.score < E.MATE - 100, 'no other move mates');
  assert(without.list.every(entry => entry.move !== 'a1a8'));
  sandbox.onmessage({ data: { cmd: 'search', id: 8, fen: START, moves: ['e2e4'], cfg: { depth: 2, time: 100, slack: 0, wobble: 0, bookPlies: 4 } } });
  const book = posted.pop();
  assert.strictEqual(book.id, 8);
  assert(book.book, 'bots use the opening book early');
  sandbox.onmessage({ data: { cmd: 'search', id: 9, fen: START, moves: ['e2e5'], depth: 1, time: 10 } });
  assert.deepStrictEqual(posted.pop(), { type: 'error', id: 9, message: 'Illegal move in search request: e2e5' });

  // Piece set: every piece renders to a self-contained SVG data URI.
  for (const color of ['w', 'b']) for (const type of 'pnbrqk') {
    const svg = pieces.svg(color, type);
    assert(svg.startsWith('<svg') && svg.endsWith('</svg>'));
    assert(!/<script|href=/i.test(svg));
    assert(pieces.dataUri(color, type).startsWith('url("data:image/svg+xml'));
  }

  // The built page embeds every web module.
  const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
  for (const file of ['web/pieces.js', 'web/coach.js', 'web/engine-client.js', 'web/app.js', 'web/training-ui.js'])
    assert(html.includes('/* ---- ' + file + ' ---- */'), 'page includes ' + file);
  console.log('ok web: engine client protocol, cancellation, fallback, worker body, pieces, page build');
}
let finished = false;
process.on('exit', code => { if (!finished && code === 0) { console.error('test/web.js stopped before finishing (a promise never settled)'); process.exitCode = 1; } });
main().then(() => { finished = true; }, error => { console.error(error); process.exit(1); });
