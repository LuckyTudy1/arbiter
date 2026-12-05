# How Arbiter rates moves

Game review and the training coach give every move a class (Best, Blunder,
Brilliant and so on), each side an accuracy, and each side a "played like"
rating. This page explains how. The code is in `web/coach.js`
(`classifyMove`, `expectedPoints`, `playedLike`) and `web/app.js`
(`judgeMove`, `startReview`, `coachJudge`).

The move classes follow the system chess.com describes for its Game Review
("Classification V2"). chess.com does not publish its formulas, so the curve
and some limits below are Arbiter's own, chosen to match the published rules.

Sources:

- [How are moves classified? What is a "blunder" or "brilliant"?](https://support.chess.com/en/articles/8572705-how-are-moves-classified-what-is-a-blunder-or-brilliant-and-etc) (chess.com Help Center)
- [Game Review](https://www.chess.com/terms/game-review) (chess.com)
- [New Classification System in Game Review](https://www.chess.com/announcements/view/new-classification-system-in-game-review) (chess.com)

## Expected points, not the evaluation bar

The engine scores positions in centipawns (100 = a pawn). A move is not
judged by how far the evaluation bar moves, because the same drop matters
very differently in different positions: going from +8 to +5 changes nothing
about the result, while going from +1 to −2 turns a good position into a
losing one.

So each score is turned into **expected points**: the share of the point the
side to move can expect, where 1.00 is a sure win, 0.50 is level and 0.00 is a
sure loss.

```
expected points = 1 / (1 + e^(−0.00368208 × slope × centipawns))
```

Scores are capped at ±15 pawns, and a forced mate counts as 1.00 or 0.00.

The `slope` depends on the player's rating, because stronger players convert
an advantage more reliably. It is 0.8 at 800 and below, rises evenly to 1.1 at
2600 and above, and is 1 (the value at 2000) when the rating is unknown. With a two-pawn advantage
that gives:

| Rating | Expected points at +2.00 |
|---|---|
| 800 | 0.64 |
| 1600 | 0.67 |
| 2600 | 0.69 |

The rating used for each side is:

| Game | White and Black |
|---|---|
| Rated game against a bot | your rating before the game; the bot's rating |
| Training game | your current rating; the bot's rating |
| Imported PGN | the `WhiteElo` and `BlackElo` tags, if present |
| Analysis board | your current rating |

## Move classes

For each move, Arbiter analyses the position before it (the engine's best
move and its score) and the position after it. The **expected points lost**
are the best move's expected points minus the played move's.

| Class | Symbol | Expected points lost |
|---|---|---|
| Best | ★ | 0 (the engine's move, or as good) |
| Excellent | ✓ | under 0.02 |
| Good | • | under 0.05 |
| Inaccuracy | ?! | under 0.10 |
| Mistake | ? | under 0.20 |
| Blunder | ?? | 0.20 or more |

These are chess.com's published limits. Because the curve flattens out when
a game is already decided, giving away a pawn when you are a rook up loses
almost nothing and is not a mistake, while the same pawn in a level position
can be.

The other classes:

- **Book**: an opening move in Arbiter's opening book, in the first 12 moves.
- **Forced**: when there is only one legal move it is always Best, and never
  Great or Brilliant.
- **Brilliant** (!!): a good piece sacrifice. All of these must hold:
  - the move is Best or Excellent;
  - it gives up material: straight after it, the opponent can win at least
    1.5 pawns' worth (an exchange or more, not just pawns) with a capture
    that holds up to exchanges;
  - the position afterwards is not bad (expected points at least 0.45, or
    0.40 for players under 1200);
  - the player was not already crushing without it: the best other move
    would leave them under 0.90.
- **Great** (!): a move critical to the result. It is the best move, and every
  other move changes the outcome: from winning to not winning, or from level
  to losing, and gives away at least 0.10 expected points (0.08 for players
  under 1200). A move that gives checkmate is Best, not Great.
- **Miss** (✕): a Mistake or Blunder straight after the opponent's mistake,
  miss or blunder, which turns a winning position into one that is no longer
  winning. It is the punishment you did not find.

"Winning" means expected points of 0.75 or more, "losing" 0.25 or less, and
anything between is "level".

### The best other move

Great and Brilliant need to know how good the alternatives were, so the
engine searches the position again with the played move left out. That gives
the best other move's own score, not a rough score from the main search.
This second search only runs for moves that could be Great or Brilliant (the
best move, or a sacrifice), so it adds little time. The review's progress bar
shows it as "Checking the critical moves…".

## Accuracy

Accuracy uses the same idea with a fixed curve (the one above with a slope
of 1, as a percentage), so the same moves always give the same accuracy
whatever the ratings.

- Each move gets `103.1668 × e^(−0.04354 × drop) − 3.1669`, from 0 to 100,
  where `drop` is the fall in win percentage.
- A side's game accuracy is the average of the arithmetic and harmonic means
  of its move accuracies, so a few big errors count more than many small
  ones.
- Book moves are left out.

## Played like

"Played like" turns a side's accuracy into a rating on Arbiter's scale, the
same scale as the bots and your own rating.

It was fitted with `tools/calibrate-played-like.js`. The eight bots played
120 games, each bot against itself and against the next bot up, and every game
was reviewed exactly as the app reviews one. The fitted curve maps accuracy to
rating, joining these points with straight lines and staying level beyond the
ends:

| Accuracy | 35 | 50 | 60 | 70 | 78 | 84 | 89 | 93 | 96 | 98.5 |
|---|---|---|---|---|---|---|---|---|---|---|
| Rating | −25 | 225 | 575 | 925 | 1150 | 1400 | 1725 | 1925 | 2250 | 2700 |

The curve's value is then pulled toward 1200 by `10 / (moves + 10)`, so a 20-move game
is pulled a third of the way and a 40-move game a fifth. It is rounded to the
nearest 50 and kept between 100 and 2800. Games with fewer than five non-book
moves get no estimate. Some examples:

| Accuracy | Moves | Played like |
|---|---|---|
| 80 | 40 | 1250 |
| 85 | 30 | 1400 |
| 95 | 40 | 1950 |
| 99 | 40 | 2400 |

One game is a small sample. The same bot's accuracy varies by about 10 points
from game to game, so a single estimate is typically about 450 points from the
player's real level. The bots from 1000 to 1600 play with very similar
accuracy, so one game cannot tell those levels apart well. The fit balances
two aims equally:

- each game's estimate is close to the bot's rating, which on its own would
  pull nearly everyone toward the middle;
- each bot's average estimate is close to its rating.

Averaged over the calibration games, the bots came out as:

| Bot | Rating | Average played like |
|---|---|---|
| Pip | 400 | 583 |
| Juniper | 700 | 1084 |
| Marlow | 1000 | 1317 |
| Sloane | 1300 | 1378 |
| Viktor | 1600 | 1433 |
| Ingrid | 1900 | 1561 |
| Orion | 2200 | 1863 |
| Arbiter | 2500 | 2435 |

To refit after changing the bots or the review, run the calibration in the
background (about 40 minutes on four cores), then fit:

```bash
node tools/calibrate-played-like.js --games 8 --jobs 4 --max-plies 200 --out calib.json
```

```bash
node tools/calibrate-played-like.js --fit calib.json
```

The data from the current calibration is in
[`benchmarks/played-like-calibration.json`](benchmarks/played-like-calibration.json).

The fit prints suggested knots and a shrink value for `PLAYED_LIKE` in
`web/coach.js`.
