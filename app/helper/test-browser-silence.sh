#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build
swiftc -swift-version 5 -target "$(uname -m)-apple-macos14.2" \
  Sources/{BrowserSilenceWatch,Chunker,CoreAudioUtil,Output}.swift Tests/BrowserSilence.swift \
  -o build/test-browser-silence
# PCMChunker の録音用 JSON は破棄し、試験結果だけ表示する。
build/test-browser-silence >/dev/null
