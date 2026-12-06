#!/usr/bin/env node
/* Turn a network trained by tools/nnue/train.c (net.bin) into the JSON model
   that arbiter-engine.js loads, and optionally check it on data.

     node tools/nnue/pack.js net.bin arbiter-nnue.json [--name gen1] [--check data.txt]

   --check reports the loss of the packed model, evaluated by the engine
   itself, on up to 20,000 positions of a datagen file (lambda 0.75), so it
   can be compared with the trainer's figures. */
'use strict';
const fs = require('fs');
const path = require('path');
const E = require(path.join(__dirname, '..', '..', 'arbiter-engine.js'));

function readBin(file) {
  const buf = fs.readFileSync(file);
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== 'ANN1' && magic !== 'ANR1') throw new Error(file + ' is not a trainer network');
  const hidden = buf.readInt32LE(4), buckets = buf.readInt32LE(8);
  const floats = new Float32Array(buf.buffer.slice(buf.byteOffset + 12, buf.byteOffset + buf.length));
  let at = 0;
  const take = n => { const out = floats.slice(at, at + n); at += n; return out; };
  const inputWeights = take(768 * hidden), hiddenBias = take(hidden), outputWeights = take(buckets * 2 * hidden), outputBias = take(buckets);
  if (at !== floats.length) throw new Error('unexpected size for ' + file);
  return { hidden, buckets, residual: magic === 'ANR1', inputWeights, hiddenBias, outputWeights, outputBias };
}

function main() {
  const argv = process.argv.slice(2);
  const files = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
  const opt = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  if (files.length < 2) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(1); }
  const parts = readBin(files[0]);
  parts.metadata = { name: opt('--name') || path.basename(files[0], '.bin'), created: new Date().toISOString().slice(0, 10) };
  const model = E.makeNnue(parts);
  fs.writeFileSync(files[1], JSON.stringify(model));
  const info = E.loadNetwork(model);
  console.log('wrote ' + files[1] + ': ' + (info.residual ? 'residual, ' : '') + 'hidden ' + info.hidden + ', buckets ' + info.buckets + ', ' + info.parameters + ' parameters, ' + (fs.statSync(files[1]).size / 1024).toFixed(0) + ' KB');
  const check = opt('--check');
  if (check) {
    const lines = fs.readFileSync(check, 'utf8').split('\n').filter(Boolean).slice(0, 20000);
    let loss = 0, n = 0;
    const sig = x => 1 / (1 + Math.exp(-x));
    for (const line of lines) {
      const [fen, score, result] = line.split('|').map(s => s.trim());
      if (Math.abs(+score) >= 3000) continue;
      const pos = new E.Position(fen), white = pos.side === E.WHITE;
      const s = white ? +score : -score, r = white ? +result : 1 - result;
      const target = 0.75 * sig(s / 400) + 0.25 * r, pred = sig(E.evaluate(pos) / 400);
      loss += (pred - target) ** 2; n++;
    }
    console.log('engine loss on ' + n + ' positions of ' + path.basename(check) + ': ' + (loss / n).toFixed(6));
  }
}
main();
