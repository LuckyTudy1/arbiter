#!/bin/sh
# level.sh ENGINE LEVEL [ROUNDS] [SEED]: one calibration level, the snapshot
# $ELO_DIR/engines/ENGINE against Stockfish 16 with UCI_LimitStrength at
# UCI_Elo LEVEL. 10+0.1, ROUNDS (default 60) random 8moves_v3 openings each
# played twice with colours swapped, 3 games at a time, no adjudication.
# Games go to $ELO_DIR/games/ENGINE-eloLEVEL-SEED.pgn.
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
DIR=${ELO_DIR:-$HOME/arbiter-elo}
cd "$DIR"
ENGINE=$1; LEVEL=$2; ROUNDS=${3:-60}; SEED=${4:-20261210}
SF=$(command -v stockfish || echo /usr/games/stockfish)
OUT=$ENGINE-elo$LEVEL-$SEED
./fastchess/fastchess \
  -engine cmd=engines/$ENGINE/arbiter.sh name=Arbiter \
  -engine cmd=$SF name=SF16-Elo$LEVEL option.UCI_LimitStrength=true option.UCI_Elo=$LEVEL option.Threads=1 option.Hash=16 \
  -each tc=10+0.1 proto=uci \
  -openings file=8moves_v3.pgn format=pgn order=random -srand $SEED \
  -rounds $ROUNDS -repeat -concurrency ${CONCURRENCY:-3} -recover \
  -pgnout file=games/$OUT.pgn timeleft=true \
  > logs/$OUT.log 2>&1
python3 "$HERE/analyze.py" games/$OUT.pgn
