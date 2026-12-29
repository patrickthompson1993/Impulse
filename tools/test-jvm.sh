#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
temporary="$(mktemp -d -t impulse-jvm)"
trap 'rm -f "$temporary/check" && rmdir "$temporary"' EXIT
xcrun swiftc -swift-version 5 -parse-as-library native/ide/{Workspace,JVMTools,Profiler}.swift native/ide/tests/JVMFixtures.swift -o "$temporary/check"
"$temporary/check"
python3 -B native/ide/tests/JVMWorkbench.py "${CRADLE_DIST:-dist}/Impulse.app"
