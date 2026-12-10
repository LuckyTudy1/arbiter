#!/usr/bin/env python3
"""Turn the calibration games into Elo figures.

Usage: python3 analyze.py games/elo2500.pgn games/elo2200.pgn ...

Every number comes from the PGN files fastchess wrote. For each Stockfish
UCI_Elo level L:
  score s      = (wins + draws/2) / games, from Arbiter's side
  Elo diff d   = -400 * log10(1/s - 1)
  Elo at level = L + d
  standard error from the opening pairs (each opening is played twice with
  colours swapped, so the pair, not the game, is the independent unit):
  SE(s) = sd(pair scores) / sqrt(pairs), SE(d) = 400 / ln(10) * SE(s) / (s (1 - s)).

Combining the levels (rule fixed before the games were played):
  primary   inverse-variance weighted mean of the levels where Arbiter scored
            25-75%; if there are none, of every level that is not 0% or 100%
  check 1   inverse-variance weighted mean of every level that is not 0%/100%
  check 2   one rating R fitted to all games at once by maximum likelihood,
            P(Arbiter scores) = 1 / (1 + 10^((L - R) / 400)), with a 95%
            interval from 4000 bootstrap resamples of opening pairs
"""
import math
import random
import re
import sys
from collections import Counter, defaultdict

ARBITER = 'Arbiter'


def games_in(path):
    text = open(path, encoding='utf-8').read()
    for block in re.split(r'\n\s*\n(?=\[Event )', text.strip()):
        tags = dict(re.findall(r'^\[(\w+) "([^"]*)"\]', block, re.M))
        if 'Result' not in tags or tags['Result'] == '*':
            continue
        yield tags


def level_of(name):
    m = re.search(r'Elo(\d+)$', name)
    return int(m.group(1)) if m else None


def elo_diff(s):
    return -400 * math.log10(1 / s - 1)


def load(paths):
    levels = {}
    for path in paths:
        for g in games_in(path):
            white, black, result = g['White'], g['Black'], g['Result']
            opponent = black if white == ARBITER else white
            level = level_of(opponent)
            pts = {'1-0': 1.0, '0-1': 0.0, '1/2-1/2': 0.5}[result]
            arb = pts if white == ARBITER else 1 - pts
            d = levels.setdefault(level, {'games': [], 'pairs': defaultdict(list), 'term': Counter()})
            d['games'].append(arb)
            d['pairs'][(path, g.get('Round'))].append(arb)
            d['term'][g.get('Termination', '?')] += 1
    return levels


def summarize(level, d):
    g = d['games']
    n = len(g)
    w, dr, l = g.count(1.0), g.count(0.5), g.count(0.0)
    s = (w + dr / 2) / n
    pairs = [sum(p) / len(p) for p in d['pairs'].values() if len(p) == 2]
    penta = Counter(int(round(sum(p) * 2)) for p in d['pairs'].values() if len(p) == 2)
    np_ = len(pairs)
    mean = sum(pairs) / np_
    var = sum((x - mean) ** 2 for x in pairs) / (np_ - 1) if np_ > 1 else 0.0
    se_s = math.sqrt(var / np_) if np_ else float('nan')
    out = {'level': level, 'n': n, 'w': w, 'd': dr, 'l': l, 's': s, 'pairs': np_,
           'penta': [penta.get(k, 0) for k in range(5)], 'se_s': se_s, 'term': dict(d['term'])}
    if 0 < s < 1:
        diff = elo_diff(s)
        se_d = 400 / math.log(10) * se_s / (s * (1 - s))
        lo_s, hi_s = max(1e-6, s - 1.96 * se_s), min(1 - 1e-6, s + 1.96 * se_s)
        out.update(diff=diff, elo=level + diff, se=se_d, ci=(level + elo_diff(lo_s), level + elo_diff(hi_s)))
    return out


def weighted(rows):
    rows = [r for r in rows if 'elo' in r and r['se'] > 0]
    if not rows:
        return None
    ws = [1 / r['se'] ** 2 for r in rows]
    est = sum(w * r['elo'] for w, r in zip(ws, rows)) / sum(ws)
    se = math.sqrt(1 / sum(ws))
    return est, se, [r['level'] for r in rows], [w / sum(ws) for w in ws]


def mle(levels_pairs):
    # levels_pairs: list of (level, [pair1 scores], ...) flattened to games
    games = [(lv, x) for lv, pairs in levels_pairs for p in pairs for x in p]

    def nll(r):
        t = 0.0
        for lv, x in games:
            p = 1 / (1 + 10 ** ((lv - r) / 400))
            p = min(max(p, 1e-12), 1 - 1e-12)
            t -= x * math.log(p) + (1 - x) * math.log(1 - p)
        return t
    lo, hi = 0.0, 4000.0
    for _ in range(100):
        a, b = lo + (hi - lo) / 3, hi - (hi - lo) / 3
        if nll(a) < nll(b):
            hi = b
        else:
            lo = a
    return (lo + hi) / 2


def main(paths):
    levels = load(paths)
    rows = [summarize(lv, levels[lv]) for lv in sorted(levels)]
    print('Per level (Arbiter vs Stockfish 16, UCI_LimitStrength=true):')
    print(f"{'UCI_Elo':>7} {'games':>5} {'W':>4} {'D':>4} {'L':>4} {'score':>7} {'Elo diff':>9} {'Elo at level':>13} {'±SE':>5} {'95% CI':>14}  pentanomial[0..2]  terminations")
    for r in rows:
        if 'elo' in r:
            ci = f"{r['ci'][0]:.0f}..{r['ci'][1]:.0f}"
            print(f"{r['level']:>7} {r['n']:>5} {r['w']:>4} {r['d']:>4} {r['l']:>4} {100 * r['s']:>6.1f}% {r['diff']:>+9.1f} {r['elo']:>13.1f} {r['se']:>5.1f} {ci:>14}  {r['penta']}  {r['term']}")
        else:
            print(f"{r['level']:>7} {r['n']:>5} {r['w']:>4} {r['d']:>4} {r['l']:>4} {100 * r['s']:>6.1f}% {'(dropped: 0% or 100%)':>44}  {r['penta']}  {r['term']}")

    mid = [r for r in rows if 'elo' in r and 0.25 <= r['s'] <= 0.75]
    usable = [r for r in rows if 'elo' in r]
    primary = weighted(mid) or weighted(usable)
    check1 = weighted(usable)
    print()
    if primary:
        est, se, used, ws = primary
        print(f"Primary (inverse-variance mean of levels scoring 25-75%: {used}, weights {[round(w, 3) for w in ws]}):")
        print(f"  {est:.1f} ± {1.96 * se:.1f} (95%)")
    if check1:
        est, se, used, ws = check1
        print(f"Check 1 (all levels not 0%/100%: {used}, weights {[round(w, 3) for w in ws]}): {est:.1f} ± {1.96 * se:.1f}")

    # Joint maximum likelihood over the usable levels, bootstrap over pairs.
    data = [(r['level'], sorted(sorted(p) for p in levels[r['level']]['pairs'].values() if len(p) == 2)) for r in usable]
    if data:
        point = mle(data)
        rng = random.Random(20261210)
        boots = []
        for _ in range(4000):
            sample = [(lv, [rng.choice(pairs) for _ in pairs]) for lv, pairs in data]
            boots.append(mle(sample))
        boots.sort()
        print(f"Check 2 (joint maximum likelihood, levels {[lv for lv, _ in data]}): {point:.1f}, "
              f"95% bootstrap interval {boots[int(0.025 * len(boots))]:.1f} .. {boots[int(0.975 * len(boots)) - 1]:.1f}")


if __name__ == '__main__':
    main(sys.argv[1:])
