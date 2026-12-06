#!/usr/bin/env node
/* Add Arbiter's classical evaluation (centipawns, White's view) as a fourth
   column to datagen files, for training residual networks
   (tools/nnue/train.c --residual).

     node tools/nnue/annotate.js in.txt [more.txt...] --out annotated/

   Each input is written to the output directory under the same name. A
   partly written last line is skipped. */
'use strict';
const fs = require('fs');
const path = require('path');
const E = require(path.join(__dirname, '..', '..', 'arbiter-engine.js'));

const argv = process.argv.slice(2), at = argv.indexOf('--out');
if (at < 0 || !argv[at + 1]) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(1); }
const out = argv[at + 1], files = argv.filter((a, i) => i !== at && i !== at + 1);
fs.mkdirSync(out, { recursive: true });
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean);
  const rows = lines.map(line => {
    const fen = line.slice(0, line.indexOf('|')).trim(), pos = new E.Position(fen);
    const stm = E.evaluateClassical(pos);
    return line + ' | ' + (pos.side === E.WHITE ? stm : -stm);
  });
  fs.writeFileSync(path.join(out, path.basename(file)), rows.join('\n') + '\n');
  console.log(path.basename(file) + ': ' + rows.length + ' positions');
}
