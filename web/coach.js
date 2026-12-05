/* Arbiter coach: move classification, accuracy, opening names, the player
 * rating system and the bot roster. Pure functions with no DOM access, shared
 * by the browser app and the Node tests. */
(function (root) {
  'use strict';

  var MATE_THRESHOLD = 29000;

  /* ---------- win probability and accuracy ---------- */
  // Expected score (0-100) for the side whose centipawn score is given.
  function winPercent(cp) {
    if (cp >= MATE_THRESHOLD) return 100;
    if (cp <= -MATE_THRESHOLD) return 0;
    var c = Math.max(-1500, Math.min(1500, cp));
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * c)) - 1);
  }

  // Per-move accuracy from the drop in win percentage (0 drop = 100%).
  function moveAccuracy(winBefore, winAfter) {
    var drop = Math.max(0, winBefore - winAfter);
    var value = 103.1668 * Math.exp(-0.04354 * drop) - 3.1669;
    return Math.max(0, Math.min(100, value));
  }

  // Game accuracy: mean of the arithmetic and harmonic means, which punishes
  // a few large errors more than a plain average.
  function gameAccuracy(accuracies) {
    if (!accuracies.length) return null;
    var sum = 0, inverse = 0;
    accuracies.forEach(function (a) { sum += a; inverse += 1 / Math.max(a, 1); });
    var arithmetic = sum / accuracies.length, harmonic = accuracies.length / inverse;
    return (arithmetic + harmonic) / 2;
  }

  /* ---------- classification ---------- */
  var CLASSES = {
    brilliant: { label: 'Brilliant', symbol: '!!', color: '#1BACA6', rank: 0 },
    great: { label: 'Great move', symbol: '!', color: '#5C8BB0', rank: 1 },
    best: { label: 'Best move', symbol: '★', color: '#81B64C', rank: 2 },
    excellent: { label: 'Excellent', symbol: '✓', color: '#96BC4B', rank: 3 },
    good: { label: 'Good', symbol: '•', color: '#96AF8B', rank: 4 },
    book: { label: 'Book', symbol: '≡', color: '#A88865', rank: 5 },
    inaccuracy: { label: 'Inaccuracy', symbol: '?!', color: '#F0C15C', rank: 6 },
    mistake: { label: 'Mistake', symbol: '?', color: '#E6912C', rank: 7 },
    miss: { label: 'Miss', symbol: '✕', color: '#EE6B55', rank: 8 },
    blunder: { label: 'Blunder', symbol: '??', color: '#CA3431', rank: 9 }
  };
  var CLASS_ORDER = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'];

  /* ---------- expected points ----------
     Moves are graded the way chess.com's Classification V2 describes it: by
     how many expected points (1 = a sure win, 0.5 = even, 0 = a sure loss) a
     move gives away compared with the best move. Expected points depend on
     the evaluation and on the player's rating, because stronger players turn
     an advantage into a win more reliably. chess.com does not publish its
     curve; ours scales the slope of the win-percentage curve above from 0.8
     (800 and below) to 1.1 (2600 and above), and an unknown rating uses 1.
     Accuracy keeps the fixed curve (winPercent), so it does not change with
     the rating. */
  function ratingSlope(rating) {
    if (typeof rating !== 'number' || !isFinite(rating)) return 1;
    return Math.max(0.8, Math.min(1.1, 0.8 + 0.2 * (rating - 800) / 1200));
  }
  function expectedPoints(cp, rating) {
    if (cp >= MATE_THRESHOLD) return 1;
    if (cp <= -MATE_THRESHOLD) return 0;
    var c = Math.max(-1500, Math.min(1500, cp));
    return 1 / (1 + Math.exp(-0.00368208 * ratingSlope(rating) * c));
  }
  // Upper limits of expected points lost for each class (chess.com's table),
  // and the expected points that count as a winning, losing or crushing position.
  var EXPECTED = { best: 0.001, excellent: 0.02, good: 0.05, inaccuracy: 0.10, mistake: 0.20, winning: 0.75, losing: 0.25, crushing: 0.90 };
  function outcomeOf(ep) { return ep >= EXPECTED.winning ? 1 : ep <= EXPECTED.losing ? -1 : 0; }

  /* Classify one move. All scores are centipawns from the mover's point of view.
     info: {
       bestScore     score of the position before the move (the engine's best line)
       playedScore   score after the played move (the negated opponent score)
       isBest        the played move is the engine's best move
       secondScore   exact score of the best move other than the played one
                     (a search that excludes the played move), when known
       legalCount    number of legal moves (1 means the move was forced)
       rating        the mover's rating, for the expected-points curve
       book          the move is in the opening book
       sacrifice     the move gives up at least a piece's worth of material
       opponentErred the opponent's previous move was a mistake, miss or blunder
       mates         the move gives checkmate (then it is Best, never Great)
     }
     Brilliant: a sound piece sacrifice. It is the best or an excellent move,
       the position afterwards is not bad, and the player would not have been
       crushing anyway with the best other move.
     Great: the best move when every other move changes the outcome (winning
       to not winning, or holding to losing) and gives away at least 0.10.
     Miss: a mistake or blunder that throws away a winning position the
       opponent's error had just offered.
     Players rated under 1200 get gentler limits for Brilliant and Great. */
  function classifyMove(info) {
    var rating = info.rating;
    var before = winPercent(info.bestScore);
    var after = info.isBest ? before : Math.min(before, winPercent(info.playedScore));
    var drop = Math.max(0, before - after);
    var epBefore = expectedPoints(info.bestScore, rating);
    var epAfter = info.isBest ? epBefore : Math.min(epBefore, expectedPoints(info.playedScore, rating));
    var loss = Math.max(0, epBefore - epAfter);
    var hasSecond = typeof info.secondScore === 'number' && isFinite(info.secondScore);
    var epSecond = hasSecond ? Math.min(epBefore, expectedPoints(info.secondScore, rating)) : null;
    var newer = typeof rating === 'number' && rating < 1200;
    var forced = info.legalCount === 1;
    var cls;
    if (info.book) cls = 'book';
    else if (forced || info.isBest || loss < EXPECTED.best) cls = 'best';
    else if (loss < EXPECTED.excellent) cls = 'excellent';
    else if (loss < EXPECTED.good) cls = 'good';
    else if (loss < EXPECTED.inaccuracy) cls = 'inaccuracy';
    else if (loss < EXPECTED.mistake) cls = 'mistake';
    else cls = 'blunder';

    if (!forced && (cls === 'best' || cls === 'excellent')) {
      var withoutIt = hasSecond ? epSecond : epBefore;
      if (info.sacrifice && epAfter >= (newer ? 0.40 : 0.45) && withoutIt < EXPECTED.crushing) cls = 'brilliant';
      else if (cls === 'best' && !info.mates && hasSecond && epBefore - epSecond >= (newer ? 0.08 : 0.10) && outcomeOf(epSecond) < outcomeOf(epBefore)) cls = 'great';
    }
    if ((cls === 'mistake' || cls === 'blunder') && info.opponentErred && outcomeOf(epBefore) === 1 && outcomeOf(epAfter) < 1) cls = 'miss';
    return { cls: cls, drop: drop, loss: loss, forced: forced, epBefore: epBefore, epAfter: epAfter, epSecond: epSecond,
      winBefore: before, winAfter: after, accuracy: moveAccuracy(before, after) };
  }

  function summarize(moves) {
    // moves: [{ color: 'w'|'b', cls, accuracy }]
    var sides = { w: { counts: {}, accuracies: [] }, b: { counts: {}, accuracies: [] } };
    CLASS_ORDER.forEach(function (c) { sides.w.counts[c] = 0; sides.b.counts[c] = 0; });
    moves.forEach(function (m) {
      var side = sides[m.color];
      side.counts[m.cls]++;
      if (m.cls !== 'book') side.accuracies.push(m.accuracy);
    });
    return {
      w: { counts: sides.w.counts, accuracy: gameAccuracy(sides.w.accuracies), moves: sides.w.accuracies.length },
      b: { counts: sides.b.counts, accuracy: gameAccuracy(sides.b.accuracies), moves: sides.b.accuracies.length }
    };
  }

  /* ---------- "played like" ----------
     The rating on Arbiter's scale that one side's play in a game resembles.
     tools/calibrate-played-like.js made the bots play each other (120 games),
     reviewed the games the way the app does, and fitted these knots:
     estimate = center + w * (knots(accuracy) - center), with
     w = moves / (moves + shrink), so short games are pulled toward the middle
     of the scale. The fit weighs each game's error and each bot's average
     equally (see the tool). Accuracy outside the knots is treated as the end knot.
     Fewer than PLAYED_LIKE.minMoves moves after the book give no estimate. */
  var PLAYED_LIKE = {
    knots: [[35, -25], [50, 225], [60, 575], [70, 925], [78, 1150], [84, 1400], [89, 1725], [93, 1925], [96, 2250], [98.5, 2700]],
    center: 1200, shrink: 10, minMoves: 5, min: 100, max: 2800, step: 50
  };
  function playedLike(side) {
    if (!side || side.accuracy === null || side.accuracy === undefined || !isFinite(side.accuracy)) return null;
    var moves = side.moves;
    if (moves === undefined && side.counts) {
      moves = 0;
      Object.keys(side.counts).forEach(function (k) { if (k !== 'book') moves += side.counts[k]; });
    }
    if (!(moves >= PLAYED_LIKE.minMoves)) return null;
    var k = PLAYED_LIKE.knots, acc = Math.max(k[0][0], Math.min(k[k.length - 1][0], side.accuracy)), i = 1;
    while (i < k.length - 1 && acc > k[i][0]) i++;
    var raw = k[i - 1][1] + (acc - k[i - 1][0]) * (k[i][1] - k[i - 1][1]) / (k[i][0] - k[i - 1][0]);
    var weight = moves / (moves + PLAYED_LIKE.shrink);
    var estimate = PLAYED_LIKE.center + (raw - PLAYED_LIKE.center) * weight;
    estimate = Math.max(PLAYED_LIKE.min, Math.min(PLAYED_LIKE.max, estimate));
    return Math.round(estimate / PLAYED_LIKE.step) * PLAYED_LIKE.step;
  }

  // A short, factual sentence about a reviewed move.
  function describe(entry) {
    var c = CLASSES[entry.cls], text = entry.san + ' is ';
    if (entry.cls === 'best') text += 'the best move.';
    else if (entry.cls === 'book') text += 'a book move.';
    else if (entry.cls === 'brilliant') text += 'brilliant: a sound sacrifice.';
    else if (entry.cls === 'great') text += 'a great move: every other move gives away much more.';
    else if (entry.cls === 'miss') text += 'a miss. The opponent’s error went unpunished.';
    else if (entry.cls === 'excellent' || entry.cls === 'good') text += c.label.toLowerCase() + '.';
    else text += (/^[aeiou]/i.test(c.label) ? 'an ' : 'a ') + c.label.toLowerCase() + '.';
    if (entry.bestSan && entry.bestSan !== entry.san && entry.cls !== 'book' && entry.cls !== 'best' && entry.cls !== 'brilliant' && entry.cls !== 'great')
      text += ' Best was ' + entry.bestSan + '.';
    return text;
  }

  /* ---------- opening names (SAN prefixes, longest match wins) ---------- */
  var OPENINGS = [
    ['e4', "King's Pawn Opening"], ['d4', "Queen's Pawn Opening"], ['c4', 'English Opening'],
    ['Nf3', 'Réti Opening'], ['g3', "King's Fianchetto Opening"], ['b3', "Nimzo-Larsen Attack"],
    ['f4', "Bird's Opening"], ['e4 e5', 'Open Game'], ['e4 e5 Nf3', "King's Knight Opening"],
    ['e4 e5 Nf3 Nc6', "King's Knight Opening: Normal Variation"], ['e4 e5 Nf3 Nc6 Bb5', 'Ruy Lopez'],
    ['e4 e5 Nf3 Nc6 Bb5 a6', 'Ruy Lopez: Morphy Defense'], ['e4 e5 Nf3 Nc6 Bb5 Nf6', 'Ruy Lopez: Berlin Defense'],
    ['e4 e5 Nf3 Nc6 Bc4', 'Italian Game'], ['e4 e5 Nf3 Nc6 Bc4 Bc5', 'Italian Game: Giuoco Piano'],
    ['e4 e5 Nf3 Nc6 Bc4 Nf6', 'Italian Game: Two Knights Defense'], ['e4 e5 Nf3 Nc6 d4', 'Scotch Game'],
    ['e4 e5 Nf3 Nc6 Nc3', 'Three Knights Opening'], ['e4 e5 Nf3 Nc6 Nc3 Nf6', 'Four Knights Game'],
    ['e4 e5 Nf3 Nf6', 'Petrov Defense'], ['e4 e5 Nf3 d6', 'Philidor Defense'], ['e4 e5 f4', "King's Gambit"],
    ['e4 e5 f4 exf4', "King's Gambit Accepted"], ['e4 e5 Nc3', 'Vienna Game'], ['e4 e5 Bc4', "Bishop's Opening"],
    ['e4 c5', 'Sicilian Defense'], ['e4 c5 Nf3 d6', 'Sicilian Defense: Modern Variations'],
    ['e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6', 'Sicilian Defense: Najdorf Variation'],
    ['e4 c5 Nf3 Nc6', 'Sicilian Defense: Old Sicilian'], ['e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6', 'Sicilian Defense: Accelerated Dragon'],
    ['e4 c5 Nf3 e6', 'Sicilian Defense: French Variation'], ['e4 c5 Nc3', 'Sicilian Defense: Closed'],
    ['e4 c5 c3', 'Sicilian Defense: Alapin Variation'], ['e4 e6', 'French Defense'],
    ['e4 e6 d4 d5 Nc3', 'French Defense: Paulsen Variation'], ['e4 e6 d4 d5 Nd2', 'French Defense: Tarrasch Variation'],
    ['e4 e6 d4 d5 e5', 'French Defense: Advance Variation'], ['e4 e6 d4 d5 exd5', 'French Defense: Exchange Variation'],
    ['e4 c6', 'Caro-Kann Defense'], ['e4 c6 d4 d5 e5', 'Caro-Kann Defense: Advance Variation'],
    ['e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5', 'Caro-Kann Defense: Classical Variation'], ['e4 d5', 'Scandinavian Defense'],
    ['e4 Nf6', "Alekhine's Defense"], ['e4 d6', 'Pirc Defense'], ['e4 g6', 'Modern Defense'],
    ['d4 d5', 'Closed Game'], ['d4 d5 c4', "Queen's Gambit"], ['d4 d5 c4 e6', "Queen's Gambit Declined"],
    ['d4 d5 c4 dxc4', "Queen's Gambit Accepted"], ['d4 d5 c4 c6', 'Slav Defense'],
    ['d4 d5 c4 e6 Nc3 c6', 'Semi-Slav Defense'], ['d4 d5 Nf3 Nf6 Bf4', 'London System'], ['d4 d5 Bf4', 'London System'],
    ['d4 Nf6 Bf4', 'London System'], ['d4 Nf6', 'Indian Defense'], ['d4 Nf6 c4 e6 Nc3 Bb4', 'Nimzo-Indian Defense'],
    ['d4 Nf6 c4 e6 Nf3 b6', "Queen's Indian Defense"], ['d4 Nf6 c4 g6', "King's Indian Defense"],
    ['d4 Nf6 c4 g6 Nc3 Bg7 e4 d6', "King's Indian Defense: Normal Variation"], ['d4 Nf6 c4 g6 Nc3 d5', 'Grünfeld Defense'],
    ['d4 Nf6 c4 c5', 'Benoni Defense'], ['d4 Nf6 c4 e6 g3', 'Catalan Opening'], ['d4 f5', 'Dutch Defense'],
    ['d4 e6 c4 f5', 'Dutch Defense'], ['c4 e5', 'English Opening: Reversed Sicilian'], ['c4 c5', 'English Opening: Symmetrical Variation'],
    ['c4 Nf6', 'English Opening: Anglo-Indian Defense'], ['Nf3 d5 g3', 'Réti Opening: King’s Indian Attack']
  ];

  function openingName(sanMoves) {
    var line = sanMoves.map(function (s) { return s.replace(/[+#!?]/g, ''); }), best = null, bestLength = 0;
    OPENINGS.forEach(function (entry) {
      var tokens = entry[0].split(' ');
      if (tokens.length > line.length || tokens.length <= bestLength) return;
      for (var i = 0; i < tokens.length; i++) if (tokens[i] !== line[i]) return;
      best = entry[1]; bestLength = tokens.length;
    });
    return best;
  }

  /* ---------- player rating ----------
     An Elo-style rating on Arbiter's own scale, rated only against the bots.
     The first ten games are provisional and move faster. */
  var START_RATING = 1000;
  function expected(rating, opponent) { return 1 / (1 + Math.pow(10, (opponent - rating) / 400)); }
  function kFactor(games, rating) { return games < 10 ? 40 : rating < 2000 ? 24 : 16; }
  function rate(profile, opponentRating, score) {
    var k = kFactor(profile.games, profile.rating);
    var delta = Math.round(k * (score - expected(profile.rating, opponentRating)));
    var rating = Math.max(100, profile.rating + delta);
    return { rating: rating, delta: rating - profile.rating, expected: expected(profile.rating, opponentRating), k: k };
  }
  function newProfile() {
    return { version: 1, rating: START_RATING, games: 0, peak: START_RATING, wins: 0, draws: 0, losses: 0, history: [], bots: {} };
  }
  function applyResult(profile, bot, score, when) {
    var change = rate(profile, bot.rating, score);
    var next = JSON.parse(JSON.stringify(profile));
    next.rating = change.rating;
    next.games++;
    next.peak = Math.max(next.peak, next.rating);
    if (score === 1) next.wins++; else if (score === 0) next.losses++; else next.draws++;
    var record = next.bots[bot.id] || (next.bots[bot.id] = { wins: 0, draws: 0, losses: 0 });
    if (score === 1) record.wins++; else if (score === 0) record.losses++; else record.draws++;
    next.history.push({ t: when || Date.now(), rating: next.rating, delta: change.delta, bot: bot.id, score: score });
    if (next.history.length > 500) next.history = next.history.slice(-500);
    return { profile: next, delta: change.delta, expected: change.expected };
  }
  function validProfile(value) {
    return value && value.version === 1 && typeof value.rating === 'number' && isFinite(value.rating) &&
      typeof value.games === 'number' && Array.isArray(value.history) && value.bots && typeof value.bots === 'object';
  }

  /* ---------- bots ----------
     Ratings are nominal points on Arbiter's own scale, spaced by search
     depth and deliberate move choice errors; they are not FIDE or site ratings. */
  var BOTS = [
    { id: 'pip', name: 'Pip', rating: 400, color: '#8BC34A', bio: 'Just learned how the knight moves.',
      cfg: { depth: 1, time: 60, slack: 400, wobble: 0.9, blunder: 0.3, book: false } },
    { id: 'juniper', name: 'Juniper', rating: 700, color: '#4DB6AC', bio: 'Plays for fun and sometimes forgets a piece.',
      cfg: { depth: 2, time: 120, slack: 250, wobble: 0.7, blunder: 0.12, bookPlies: 4 } },
    { id: 'marlow', name: 'Marlow', rating: 1000, color: '#64B5F6', bio: 'A friendly club regular.',
      cfg: { depth: 3, time: 200, slack: 150, wobble: 0.5, blunder: 0.05, bookPlies: 6 } },
    { id: 'sloane', name: 'Sloane', rating: 1300, color: '#9575CD', bio: 'Grinds out tournament points.',
      cfg: { depth: 4, time: 300, slack: 90, wobble: 0.4, blunder: 0.02, bookPlies: 8 } },
    { id: 'viktor', name: 'Viktor', rating: 1600, color: '#F06292', bio: 'Sharp tactician who loves an attack.',
      cfg: { depth: 6, time: 500, slack: 50, wobble: 0.3, bookPlies: 10 } },
    { id: 'ingrid', name: 'Ingrid', rating: 1900, color: '#FF8A65', bio: 'Squeezes small positional edges.',
      cfg: { depth: 8, time: 900, slack: 25, wobble: 0.2, bookPlies: 12 } },
    { id: 'orion', name: 'Orion', rating: 2200, color: '#FFD54F', bio: 'Calculates deeply and rarely slips.',
      cfg: { depth: 12, time: 1800, slack: 10, wobble: 0.1, bookPlies: 14 } },
    { id: 'arbiter', name: 'Arbiter', rating: 2500, color: '#E0E0E0', bio: 'Full strength. No mercy.',
      cfg: { depth: 64, time: 3000, slack: 0, wobble: 0, bookPlies: 16 } }
  ];
  function botById(id) { for (var i = 0; i < BOTS.length; i++) if (BOTS[i].id === id) return BOTS[i]; return null; }

  /* ---------- time controls ---------- */
  var TIME_CONTROLS = [
    { id: 'none', label: 'No clock', base: 0, inc: 0 },
    { id: '1+0', label: '1 min', base: 60, inc: 0, kind: 'Bullet' },
    { id: '3+2', label: '3 | 2', base: 180, inc: 2, kind: 'Blitz' },
    { id: '5+0', label: '5 min', base: 300, inc: 0, kind: 'Blitz' },
    { id: '10+0', label: '10 min', base: 600, inc: 0, kind: 'Rapid' },
    { id: '15+10', label: '15 | 10', base: 900, inc: 10, kind: 'Rapid' }
  ];
  function formatClock(ms) {
    ms = Math.max(0, ms);
    var total = Math.ceil(ms / 1000);
    if (ms < 10000) return (ms / 1000).toFixed(1);
    var m = Math.floor(total / 60), s = total % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  // Engine thinking time on a clock: never more than its level allows.
  function engineBudget(remainingMs, incSec, levelMs) {
    if (!remainingMs) return levelMs;
    return Math.max(50, Math.min(levelMs, remainingMs / 30 + incSec * 750));
  }

  /* ---------- PGN ---------- */
  function pgnTagValue(value) { return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }
  function buildPgn(tags, sanMoves, result, startPly) {
    var lines = Object.keys(tags).map(function (k) { return '[' + k + ' "' + pgnTagValue(tags[k]) + '"]'; });
    var tokens = [], ply = startPly || 0;
    sanMoves.forEach(function (san, i) {
      var n = Math.floor((ply + i) / 2) + 1;
      if ((ply + i) % 2 === 0) tokens.push(n + '.');
      else if (i === 0) tokens.push(n + '...');
      tokens.push(san);
    });
    tokens.push(result || '*');
    var body = '', line = '';
    tokens.forEach(function (t) {
      if ((line + ' ' + t).length > 79) { body += line + '\n'; line = t; } else line = line ? line + ' ' + t : t;
    });
    return lines.join('\n') + '\n\n' + body + line + '\n';
  }
  // Movetext tokens of the first game in a PGN, without comments or variations.
  function parsePgn(text) {
    var tags = {}, tagPattern = /^\s*\[(\w+)\s+"((?:[^"\\]|\\.)*)"\]\s*$/gm, match;
    while ((match = tagPattern.exec(text))) tags[match[1]] = match[2].replace(/\\(.)/g, '$1');
    var body = text.replace(/^\s*\[.*\]\s*$/gm, ' ').replace(/\{[^}]*\}/g, ' ').replace(/;[^\n]*/g, ' ');
    var depth = 0, flat = '';
    for (var i = 0; i < body.length; i++) {
      var ch = body[i];
      if (ch === '(') depth++; else if (ch === ')') depth = Math.max(0, depth - 1); else if (!depth) flat += ch;
    }
    var result = null, moves = [];
    flat.replace(/\$\d+/g, ' ').split(/\s+/).forEach(function (token) {
      if (!token) return;
      if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(token)) { result = token; return; }
      token = token.replace(/^\d+\.+/, '');
      if (!token || /^\d+\.*$/.test(token)) return;
      moves.push(token);
    });
    return { tags: tags, moves: moves, result: result };
  }

  var api = {
    winPercent: winPercent, moveAccuracy: moveAccuracy, gameAccuracy: gameAccuracy,
    CLASSES: CLASSES, CLASS_ORDER: CLASS_ORDER, classifyMove: classifyMove, summarize: summarize, describe: describe,
    PLAYED_LIKE: PLAYED_LIKE, playedLike: playedLike,
    expectedPoints: expectedPoints, ratingSlope: ratingSlope, EXPECTED: EXPECTED, outcomeOf: outcomeOf,
    openingName: openingName, START_RATING: START_RATING, expected: expected, kFactor: kFactor, rate: rate,
    newProfile: newProfile, applyResult: applyResult, validProfile: validProfile,
    BOTS: BOTS, botById: botById, TIME_CONTROLS: TIME_CONTROLS, formatClock: formatClock, engineBudget: engineBudget,
    buildPgn: buildPgn, parsePgn: parsePgn
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ArbiterCoach = api;
})(typeof self !== 'undefined' ? self : this);
