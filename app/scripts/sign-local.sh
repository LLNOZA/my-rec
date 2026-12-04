#!/bin/bash
# アプリを固定の署名で署名し直す（macOS の許可が、作り直しても引き継がれるように）。
# 使い方: scripts/sign-local.sh [myrec.app のパス]
# 署名の鍵：$MYREC_SIGN_KEYCHAIN（既定 ~/.myrec-signing/myrec-signing.keychain-db）の「myrec Local Code Signing」。
# 鍵がなければ、これまでどおりアドホック署名にする（そのときは、作り直すたびに許可が外れる）。
set -euo pipefail
APP="${1:-$(cd "$(dirname "$0")/.." && pwd)/target/release/bundle/macos/myrec.app}"
KC="${MYREC_SIGN_KEYCHAIN:-$HOME/.myrec-signing/myrec-signing.keychain-db}"
NAME="myrec Local Code Signing"
ID="-"
if [ -f "$KC" ]; then
  PASS_FILE="$(dirname "$KC")/p12.pass"
  [ -f "$PASS_FILE" ] && security unlock-keychain -p "$(cat "$PASS_FILE")" "$KC"
  # 検索の一覧に入れる（codesign が鍵を見つけられるように）
  if ! security list-keychains -d user | grep -q "$KC"; then
    security list-keychains -d user -s $(security list-keychains -d user | tr -d '"') "$KC"
  fi
  ID="$NAME"
fi
codesign --force -s "$ID" --identifier jp.myrec.helper "$APP/Contents/Resources/myrec-helper.app"
codesign --force -s "$ID" "$APP"
codesign --verify --deep --strict "$APP"
echo "signed: $APP ($ID)"
codesign -d -r- "$APP/Contents/Resources/myrec-helper.app" 2>&1 | tail -1
