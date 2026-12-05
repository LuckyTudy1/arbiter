#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const E = require('../arbiter-engine.js');
const LearningCore = require('../training.js');

function parse(argv) {
  const values = { generations: 1, games: 8, 'arena-games': 400, movetime: 10, depth: 3,
    'max-plies': 240, epochs: 4, 'learning-rate': 0.0001, 'batch-size': 32, optimizer: 'adam',
    'result-weight': 0, 'weight-decay': 0,
    'replay-size': 20000, gate: 'sprt', 'gate-elo0': 0, 'gate-elo1': 15, seed: 1, output: '.arbiter-training' };
  const text = ['output', 'resume', 'optimizer', 'gate'];
  const switches = new Set(['continuous', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || (!(key in values) && !switches.has(key) && key !== 'resume')) throw new Error('Unknown argument: ' + argv[i]);
    if (switches.has(key)) { values[key] = true; continue; }
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error('Missing value for --' + key);
    values[key] = text.includes(key) ? value : Number(value);
  }
  for (const [key, val] of Object.entries(values)) {
    const signed = key === 'gate-elo0' || key === 'gate-elo1';
    const zeroAllowed = ['seed', 'result-weight', 'weight-decay'].includes(key);
    const fractional = ['learning-rate', 'gate-elo0', 'gate-elo1', 'result-weight', 'weight-decay'].includes(key);
    if (typeof val === 'number' && (!Number.isFinite(val) || (signed ? false : zeroAllowed ? val < 0 : val <= 0) ||
      (!fractional && !Number.isInteger(val)))) throw new Error('Invalid --' + key);
  }
  if (!['adam', 'sgd'].includes(values.optimizer)) throw new Error('--optimizer must be adam or sgd');
  if (!['sprt', 'hoeffding'].includes(values.gate)) throw new Error('--gate must be sprt or hoeffding');
  if (!(values['gate-elo1'] > values['gate-elo0'])) throw new Error('--gate-elo1 must exceed --gate-elo0');
  if (values['arena-games'] % 2) throw new Error('--arena-games must be even for paired colours');
  if (values['result-weight'] > 1) throw new Error('--result-weight must be between 0 and 1');
  if (values['weight-decay'] >= 1) throw new Error('--weight-decay must be below 1');
  return values;
}
function atomicJSON(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(data) + '\n');
  fs.renameSync(file + '.tmp', file);
}
async function main(argv) {
  const args = parse(argv);
  if (args.help) {
    console.log('Usage: npm run train -- [--generations 1 | --continuous] [--output .arbiter-training]\n' +
      '  --games 8 --arena-games 400 --movetime 10 --depth 3 --max-plies 240\n' +
      '  --epochs 4 --optimizer adam --learning-rate 0.0001 --batch-size 32 --replay-size 20000 --seed 1\n' +
      '  --result-weight 0 --weight-decay 0   (blend game results into labels; L2 decay)\n' +
      '  --gate sprt --gate-elo0 0 --gate-elo1 15   (or --gate hoeffding)\n' +
      '  --resume path/to/checkpoint.json\n' +
      'Existing output/checkpoint.json resumes automatically. --arena-games is the most games the\n' +
      'sequential gate may play; it stops as soon as the test decides. A training run does not\n' +
      'establish an absolute Elo rating.');
    return;
  }
  const directory = path.resolve(args.output);
  const checkpoint = path.resolve(args.resume || path.join(directory, 'checkpoint.json'));
  let state = { format: 'arbiter-training', version: 1, generation: 0, champion: null, replay: null };
  if (fs.existsSync(checkpoint)) {
    state = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
    if (state.format !== 'arbiter-training' || state.version !== 1 || !Number.isInteger(state.generation) || state.generation < 0) throw new Error('Unsupported training checkpoint');
    E.loadNetwork(state.champion);
    console.log('Resuming generation ' + (state.generation + 1) + ' from ' + checkpoint);
  } else if (args.resume) throw new Error('Resume checkpoint does not exist: ' + checkpoint);
  const savedOptions = state.options || (state.report && state.report.options) || {};
  const optionNames = { games: 'selfPlayGames', 'arena-games': 'arenaGames', movetime: 'moveTime',
    depth: 'maxDepth', 'max-plies': 'maxPlies', epochs: 'epochs',
    'learning-rate': 'learningRate', 'replay-size': 'maxReplay', seed: 'seed', optimizer: 'optimizer',
    'batch-size': 'batchSize', gate: 'gate', 'gate-elo0': 'gateElo0', 'gate-elo1': 'gateElo1',
    'result-weight': 'resultWeight', 'weight-decay': 'weightDecay' };
  for (const [flag, name] of Object.entries(optionNames)) {
    if (!argv.includes('--' + flag) && savedOptions[name] !== undefined) args[flag] = savedOptions[name];
  }
  const trainer = LearningCore(E);
  for (let run = 0; args.continuous || run < args.generations; run++) {
    const opts = { selfPlayGames: args.games, arenaGames: args['arena-games'], moveTime: args.movetime,
      maxDepth: args.depth, maxPlies: args['max-plies'], epochs: args.epochs,
      learningRate: args['learning-rate'], maxReplay: args['replay-size'], optimizer: args.optimizer,
      batchSize: args['batch-size'], gate: args.gate, gateElo0: args['gate-elo0'], gateElo1: args['gate-elo1'],
      resultWeight: args['result-weight'], weightDecay: args['weight-decay'],
      seed: args.seed, generation: state.generation + 1 };
    const result = trainer.runGeneration(state.champion, state.replay, opts, progress => {
      console.log(JSON.stringify(progress));
    });
    state = { format: 'arbiter-training', version: 1, generation: result.report.generation,
      champion: result.champion, replay: result.replay, report: result.report, options: opts };
    // Publish supporting artifacts before the checkpoint that commits this generation.
    atomicJSON(path.join(directory, 'candidate.json'), result.candidate);
    atomicJSON(path.join(directory, 'champion.json'), result.champion);
    atomicJSON(path.join(directory, 'reports', 'generation-' + state.generation + '.json'), result.report);
    atomicJSON(path.join(directory, 'checkpoint.json'), state);
    console.log('Generation ' + state.generation + ': ' + (result.promoted ? 'candidate promoted' : 'champion retained') + '. Saved ' + path.join(directory, 'checkpoint.json'));
    await new Promise(resolve => setImmediate(resolve));
  }
}
if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { main, parse, atomicJSON };
