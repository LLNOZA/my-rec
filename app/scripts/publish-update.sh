#!/bin/bash
# 自動更新（CONTRACTS.md 16章）：署名・公証済みのアプリ（.app.tar.gz）に更新用の署名を付け、
# Cloudflare の Worker（server/public/updates/）から配れる形にする。ビルド用アカウントで実行する。
# 使い方: bash app/scripts/publish-update.sh [.app.tar.gz の場所] [--deploy]
#   更新用の秘密鍵は ~/.myrec/updater.key（このアカウントだけ。リポジトリには置かない）
#   MYREC_NOTES="変更点" で、更新の画面に出す文を入れる
#   MYREC_ALLOW_UNSIGNED=1 は試験用（Developer ID の確認を飛ばす。配ってはいけない）
set -euo pipefail
DEPLOY=0; TAR=""
for a in "$@"; do if [ "$a" = "--deploy" ]; then DEPLOY=1; else TAR="$a"; fi; done
# 場所は、呼び出したフォルダから見たものでよい（このあと app/ へ移るので、先に絶対パスにする）
if [ -n "$TAR" ] && [ -f "$TAR" ]; then TAR="$(cd "$(dirname "$TAR")" && pwd)/$(basename "$TAR")"; fi
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT/app"
[ -n "$TAR" ] || TAR=$(ls -t dist-mac/myrec-*.app.tar.gz 2>/dev/null | head -1 || true)
[ -n "$TAR" ] && [ -f "$TAR" ] || { echo ".app.tar.gz がありません（先に 署名用アカウント 側で release-devid.sh）"; exit 1; }
KEY="${MYREC_UPDATER_KEY:-$HOME/.myrec/updater.key}"
[ -f "$KEY" ] || { echo "更新用の秘密鍵がありません: $KEY"; exit 1; }
# 置き場は server/updates/（git には入れない）。デプロイのたびに、wrangler が public/updates/ へ写す（wrangler.toml の [build]）。
# public/ は、ブラウザ版を作り直すと空になるので、そこだけに置いてはいけない
OUT="${MYREC_UPDATES_DIR:-../server/updates}"
# 配る先の URL は、リポジトリ直下の .env.local（.gitignore 済み）の MYREC_SERVER_URL から。公開リポジトリには書かない
ENV_LOCAL="$ROOT/.env.local"
SERVER_URL="${MYREC_SERVER_URL:-$( [ -f "$ENV_LOCAL" ] && sed -n 's/^MYREC_SERVER_URL=//p' "$ENV_LOCAL" | tail -1 | tr -d '"' )}"
BASE="${MYREC_UPDATES_BASE:-${SERVER_URL%/}/updates}"
[ "$BASE" != "/updates" ] || { echo "配る先がありません。.env.local に MYREC_SERVER_URL を入れてください"; exit 1; }

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
tar -xzf "$TAR" -C "$WORK"
APP="$WORK/myrec.app"
[ -d "$APP" ] || { echo "中に myrec.app がありません"; exit 1; }
VER=$(/usr/libexec/PlistBuddy -c "Print CFBundleShortVersionString" "$APP/Contents/Info.plist")
ARCHS=$(lipo -archs "$APP/Contents/MacOS/myrec")
echo "版: ${VER}（${ARCHS}）"

# 1) 配ってよいアプリか（Developer ID で署名され、公証されている）
if [ "${MYREC_ALLOW_UNSIGNED:-0}" = "1" ]; then
  echo "【試験用】Developer ID の確認を飛ばします"
else
  codesign --verify --deep --strict "$APP"
  spctl -a -vv -t exec "$APP" 2>&1 | tee "$WORK/spctl.txt"
  grep -q "accepted" "$WORK/spctl.txt" && grep -q "Notarized Developer ID" "$WORK/spctl.txt" || { echo "公証済みの Developer ID のアプリではありません"; exit 1; }
fi

# 2) 更新用の署名（アプリに入っている公開鍵と対の鍵）
mkdir -p "$OUT"
NAME="myrec-$VER.app.tar.gz"
cp "$TAR" "$WORK/$NAME"
TAURI_SIGNING_PRIVATE_KEY_PATH="$KEY" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="" npx tauri signer sign "$WORK/$NAME" >/dev/null
SIG=$(cat "$WORK/$NAME.sig")

# 3) 置く（前の版の入れ物は消す）
find "$OUT" -name 'myrec-*.app.tar.gz' -delete
cp "$WORK/$NAME" "$OUT/$NAME"
PLATFORMS=""
for a in $ARCHS; do
  case "$a" in arm64) p="darwin-aarch64";; x86_64) p="darwin-x86_64";; *) continue;; esac
  PLATFORMS="$PLATFORMS${PLATFORMS:+,}\"$p\":{\"signature\":\"$SIG\",\"url\":\"$BASE/$NAME\"}"
done
NOTES_JSON=$(python3 -c 'import json,os;print(json.dumps(os.environ.get("MYREC_NOTES","")))')
printf '{"version":"%s","notes":%s,"pub_date":"%s","platforms":{%s}}\n' "$VER" "$NOTES_JSON" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$PLATFORMS" > "$OUT/latest.json"
echo "置きました: $OUT/latest.json"; cat "$OUT/latest.json"; ls -la "$OUT"

# 4) 配る（Cloudflare にデプロイ）。ブラウザ版の画面も一緒に出るので、先に ui で npm run build:web をしておく
if [ "$DEPLOY" = "1" ]; then
  (cd ../server && npx wrangler deploy)
  curl -fsS "$BASE/latest.json" | head -c 300; echo
else
  echo "配るには: cd server && npx wrangler deploy（または、このスクリプトに --deploy）"
fi
