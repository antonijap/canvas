#!/bin/bash
# Compile the views with a test entry point, so no app window or server is started.
set -euo pipefail
cd "$(dirname "$0")/.."
test_name=${1:?Pass the Swift test name}
shift
out="$PWD/../../qa/out"
mkdir -p "$out"
sources=()
for file in *.swift; do
    case "$file" in main.swift|QA.swift) ;; *) sources+=("$file") ;; esac
done
swiftc -parse-as-library -whole-module-optimization -target "$(uname -m)-apple-macos26.0" -module-cache-path "$out/swift-offscreen-cache" \
    "${sources[@]}" DesignSystem/*.swift Tests/OffscreenSupport.swift "Tests/$test_name.swift" -o "$out/$test_name"
"$out/$test_name" "$@"
