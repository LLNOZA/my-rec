#!/bin/bash
# myrec.app から .pkg のインストーラーを作る（インストール後に、確認の印を消し・古い許可を消し・起動する）
set -euo pipefail
cd "$(dirname "$0")/.."
APP=target/release/bundle/macos/myrec.app
VER=$(/usr/libexec/PlistBuddy -c "Print CFBundleShortVersionString" "$APP/Contents/Info.plist")
OUT=dist-mac/myrec-$VER.pkg
ROOT=$(mktemp -d)
mkdir -p "$ROOT/Applications"
cp -R "$APP" "$ROOT/Applications/"
pkgbuild --root "$ROOT" --identifier jp.myrec.pkg --version "$VER" --install-location / --scripts scripts/pkg --compression latest --min-os-version 14.2 "$OUT" >/dev/null
rm -rf "$ROOT"
ls -la "$OUT"
