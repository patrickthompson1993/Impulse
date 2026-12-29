#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
temporary="$(mktemp -d -t impulse-jvm)"
trap 'rm -f "$temporary/check" && rmdir "$temporary"' EXIT
local_tools="$HOME/Library/Application Support/Impulse/Toolchains"
local_jdk="$local_tools/jdk-21/Contents/Home"
if [[ -z "${JAVA_HOME:-}" && -x "$local_jdk/bin/java" ]]; then
    export JAVA_HOME="$local_jdk"
fi
if [[ -z "${KOTLIN_HOME:-}" && -x "$local_tools/kotlinc/bin/kotlinc" ]]; then
    export KOTLIN_HOME="$local_tools/kotlinc"
fi
export PATH="${JAVA_HOME:+$JAVA_HOME/bin:}${KOTLIN_HOME:+$KOTLIN_HOME/bin:}$PATH"
xcrun swiftc -swift-version 5 -parse-as-library native/ide/{Workspace,JVMTools,JVMAnalysis,Profiler}.swift native/ide/tests/JVMFixtures.swift -o "$temporary/check"
"$temporary/check"
"$temporary/check" --analysis-only
python3 -B native/ide/tests/JVMAnalysis.py
python3 -B native/ide/tests/JVMWorkbench.py "${CRADLE_DIST:-dist}/Impulse.app"
python3 -B native/ide/tests/JVMWorkbench.py "${CRADLE_DIST:-dist}/Impulse.app" --analysis-only
