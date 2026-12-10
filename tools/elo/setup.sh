#!/bin/sh
# Sets up the Elo test bench used for docs/benchmarks/ELO.md:
#   fastchess 1.8.3-alpha (commit 319f46b), built from source
#   the 8moves_v3 opening book from official-stockfish/books (commit 37751b0)
#   Stockfish 16 (Debian/Ubuntu package `stockfish`, 16-1build1), which must
#   already be installed as /usr/games/stockfish or on PATH.
# The bench lives in $ELO_DIR (default: $HOME/arbiter-elo).
set -e
DIR=${ELO_DIR:-$HOME/arbiter-elo}
mkdir -p "$DIR/games" "$DIR/logs" "$DIR/engines" && cd "$DIR"

SF=$(command -v stockfish || echo /usr/games/stockfish)
[ -x "$SF" ] || { echo "Install Stockfish 16 first (apt install stockfish)"; exit 1; }
echo uci | "$SF" | head -1

if [ ! -x fastchess/fastchess ]; then
  git clone https://github.com/Disservin/fastchess.git
  (cd fastchess && git checkout 319f46b && make -j"$(nproc)")
fi
./fastchess/fastchess --version 2>/dev/null | head -1 || true

if [ ! -f 8moves_v3.pgn ]; then
  git clone --depth 1 --filter=blob:none --sparse https://github.com/official-stockfish/books.git books
  (cd books && git sparse-checkout set --no-cone 8moves_v3.pgn.zip)
  unzip -o books/8moves_v3.pgn.zip
fi
echo "5835239f88cc2c7511b177c32392a69f3ede21819cf0616f80a7f907cd21d17e  8moves_v3.pgn" | sha256sum -c
echo "Bench ready in $DIR"
