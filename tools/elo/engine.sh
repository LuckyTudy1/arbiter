#!/bin/sh
# engine.sh NAME [FILE]: snapshot an Arbiter build as $ELO_DIR/engines/NAME
# (default FILE: this repository's arbiter-engine.js) with a UCI start script,
# so a match keeps using the same code while the repository changes.
set -e
DIR=${ELO_DIR:-$HOME/arbiter-elo}
REPO=$(cd "$(dirname "$0")/../.." && pwd)
SRC=${2:-$REPO/arbiter-engine.js}
mkdir -p "$DIR/engines/$1"
cp "$SRC" "$DIR/engines/$1/arbiter-engine.js"
printf '#!/bin/sh\nexec node "$(dirname "$0")/arbiter-engine.js" "$@"\n' > "$DIR/engines/$1/arbiter.sh"
chmod +x "$DIR/engines/$1/arbiter.sh"
sha256sum "$DIR/engines/$1/arbiter-engine.js"
