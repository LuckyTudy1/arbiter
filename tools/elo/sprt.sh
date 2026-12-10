#!/bin/sh
# sprt.sh NEW BASE [TC] [ELO1]: SPRT between two snapshots in $ELO_DIR/engines
# (see engine.sh). Logistic Elo, H0: elo <= 0, H1: elo >= ELO1 (default 10),
# alpha = beta = 0.05. 8moves_v3 openings in random order, each played with
# both colours; TC default 10+0.1; 4 games at a time (CONCURRENCY to change).
set -e
DIR=${ELO_DIR:-$HOME/arbiter-elo}
cd "$DIR"; mkdir -p sprt
NEW=$1; BASE=$2; TC=${3:-10+0.1}; ELO1=${4:-10}; SEED=${SEED:-$(date +%s)}
TAG=$NEW-vs-$BASE-$(echo $TC | tr '+/' '__')-$SEED
./fastchess/fastchess \
  -engine cmd=engines/$NEW/arbiter.sh name=$NEW \
  -engine cmd=engines/$BASE/arbiter.sh name=$BASE \
  -each tc=$TC proto=uci \
  -openings file=8moves_v3.pgn format=pgn order=random -srand $SEED \
  -rounds 5000 -repeat -concurrency ${CONCURRENCY:-4} -recover \
  -sprt elo0=0 elo1=$ELO1 alpha=0.05 beta=0.05 model=logistic -ratinginterval 20 \
  -pgnout file=sprt/$TAG.pgn timeleft=true \
  > sprt/$TAG.log 2>&1
grep -B2 -A12 "^Results of" sprt/$TAG.log | tail -16
