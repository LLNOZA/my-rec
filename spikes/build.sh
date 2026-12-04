#!/bin/bash
# 試作アプリ2つを、Intel・Apple シリコン両対応（macOS 14.2 以降）でビルドする
set -e
cd "$(dirname "$0")"
T=$(mktemp -d)
for pair in audio:AudioSpike speech:SpeechSpike; do
  d=${pair%%:*}; n=${pair##*:}
  swiftc -O -swift-version 5 -target arm64-apple-macos14.2  $d/main.swift -o $T/$n-arm
  swiftc -O -swift-version 5 -target x86_64-apple-macos14.2 $d/main.swift -o $T/$n-x86
  lipo -create $T/$n-arm $T/$n-x86 -output $d/build/$n.app/Contents/MacOS/$n
  codesign -s - --force $d/build/$n.app 2>/dev/null
  lipo -info $d/build/$n.app/Contents/MacOS/$n
done
rm -rf "$T"
