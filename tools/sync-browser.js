#!/usr/bin/env node
'use strict';
// Builds the standalone offline page, index.html, from web/shell.html and the
// same engine source Node uses. Never hand-edit index.html: edit web/ and the
// engine, then run `npm run build`. `--check` fails if index.html is stale.
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const engine = read('arbiter-engine.js');
const core = engine.slice(engine.indexOf('function ChessCore('), engine.indexOf('\n\nChessCore.call(globalThis);'));
const learning = require('../training.js').toString();
// The page's own engine only validates moves and acts as a fallback; workers search.
const engineBlock = core + '\n\n' + learning + '\n\nChessCore(undefined, { ttBits: 16 });';
const appFiles = ['web/config.js', 'web/pieces.js', 'web/coach.js', 'web/accounts.js', 'web/engine-client.js', 'web/app.js', 'web/training-ui.js'];
// The built-in network, when present, is loaded by web/app.js as self.ArbiterNet.
const netFile = path.join(root, 'arbiter-nnue.json');
const netBlock = fs.existsSync(netFile) ? '/* ---- arbiter-nnue.json ---- */\nself.ArbiterNet = ' + JSON.stringify(JSON.parse(fs.readFileSync(netFile, 'utf8'))) + ';\n' : '';
const appBlock = netBlock + appFiles.map(file => '/* ---- ' + file + ' ---- */\n' + read(file)).join('\n');
const style = read('web/app.css');

for (const [name, text] of [['engine', engineBlock], ['app', appBlock]])
  if (/<\/script/i.test(text)) throw new Error('The ' + name + ' source contains "</script", which would end the inline script early');

function fill(html, begin, end, content) {
  const start = html.indexOf(begin), stop = html.indexOf(end);
  if (start < 0 || stop < start) throw new Error('Template is missing ' + begin);
  return html.slice(0, start + begin.length) + '\n' + content + '\n' + html.slice(stop);
}

let html = read('web/shell.html');
html = fill(html, '/* BEGIN GENERATED STYLE */', '/* END GENERATED STYLE */', style);
html = fill(html, '// BEGIN GENERATED ENGINE', '// END GENERATED ENGINE', engineBlock);
html = fill(html, '// BEGIN GENERATED APP', '// END GENERATED APP', appBlock);

const target = path.join(root, 'index.html');
const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
if (process.argv.includes('--check')) {
  if (html !== current) { console.error('Browser page is stale. Run npm run build.'); process.exitCode = 1; }
} else fs.writeFileSync(target, html);
