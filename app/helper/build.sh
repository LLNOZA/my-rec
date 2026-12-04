#!/bin/bash
# myrec-helper.app をビルドする（Intel・Apple シリコン両対応、macOS 14.2 以降、アドホック署名）
set -euo pipefail
cd "$(dirname "$0")"
APP=build/myrec-helper.app
TMP=build/.obj
rm -rf "$TMP"; mkdir -p "$TMP" "$APP/Contents/MacOS" "$APP/Contents/Resources"
SRCS=(Sources/*.swift)
PIDS=()
for arch in arm64 x86_64; do
  swiftc -O -swift-version 5 -target $arch-apple-macos14.2 -module-name myrec_helper "${SRCS[@]}" -o "$TMP/myrec-helper-$arch" &
  PIDS+=($!)
done
for p in "${PIDS[@]}"; do wait "$p"; done
lipo -create "$TMP/myrec-helper-arm64" "$TMP/myrec-helper-x86_64" -output "$APP/Contents/MacOS/myrec-helper"
cp ../src-tauri/icons/icon.icns "$APP/Contents/Resources/myrec.icns"
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>jp.myrec.helper</string>
<key>CFBundleName</key><string>myrec-helper</string>
<key>CFBundleDisplayName</key><string>myrec 音声</string>
<key>CFBundleExecutable</key><string>myrec-helper</string>
<key>CFBundleIconFile</key><string>myrec.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
<key>LSMinimumSystemVersion</key><string>14.2</string>
<key>LSUIElement</key><true/>
<key>NSMicrophoneUsageDescription</key><string>myrec が、会議中のあなたの声を文字起こしするためにマイクを使います。</string>
<key>NSAudioCaptureUsageDescription</key><string>myrec が、会議の相手の声を文字起こしするために、選んだブラウザの音だけを取得します。</string>
<key>NSSpeechRecognitionUsageDescription</key><string>myrec が、会議の音声を Mac の中だけで文字にするために音声認識を使います。</string>
<key>NSCalendarsFullAccessUsageDescription</key><string>myrec が、カレンダーの画面に予定を出し、予定を作ったり直したりするため、また会議の開始前にお知らせするためにカレンダーを使います。</string>
<key>NSCalendarsUsageDescription</key><string>myrec が、これからの会議の予定（題名・時刻・会議の URL）を読んで、開始前にお知らせするためにカレンダーを使います。</string>
<key>NSAppleEventsUsageDescription</key><string>myrec が、ブラウザで開いている会議（Meet・Zoom・Teams・Webex）の URL を読み取るために、ブラウザを操作する許可を使います。タブの URL と題名を読むだけで、ほかの操作はしません。</string>
</dict></plist>
PLIST
codesign -s - --force --identifier jp.myrec.helper "$APP" 2>/dev/null
rm -rf "$TMP"
lipo -info "$APP/Contents/MacOS/myrec-helper"
