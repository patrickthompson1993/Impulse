#!/bin/bash
# The editor and test pages work offline once the browser is installed.
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -B tools/ide.py
export CRADLE_RUNTIME="$PWD/compiler/compiler.wasm"
export CRADLE_IDE="${CRADLE_DIST:-$PWD/dist}/IDE.html"
if [ "$#" -eq 0 ]; then
    set -- tests/ide*.mjs tests/relay.mjs
fi
for testfile in "$@"; do
    echo "Checking $testfile"
    node "$testfile"
done
