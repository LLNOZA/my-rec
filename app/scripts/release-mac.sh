#!/bin/bash
# ビルド済みの Mac 版を署名・公証してそのまま公開。失敗後は公証済みの 3 点を再利用する。
set -euo pipefail
cd "$(dirname "$0")/../.."
VER=$(node -p "require('./app/src-tauri/tauri.conf.json').version")
SHA=$(git rev-parse HEAD)
git fetch -q origin main
test "$SHA" = "$(git rev-parse origin/main)" && git diff --quiet HEAD -- app server ||
  { echo 'クリーンな main のビルドを使ってください'; exit 1; }
[ -r "${MYREC_UPDATER_KEY:-$HOME/.myrec/updater.key}" ] || { echo '自動更新の署名鍵が必要です'; exit 1; }
test -s .env.local && grep -Eq '^MYREC_SERVER_URL="?https://' .env.local ||
  { echo '配布先を設定してください'; exit 1; }
gh repo view --json nameWithOwner >/dev/null
prefix="app/dist-mac/myrec-$VER"
if [ ! -s "$prefix.app.tar.gz" ] || [ ! -s "$prefix.dmg" ] || [ ! -s "$prefix.pkg" ]; then
  app="${MYREC_APP:-app/target/release/bundle/macos/myrec.app}"
  test "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$VER" ||
    { echo "ビルドした Mac 版を確認してください（$VER）"; exit 1; }
  export MYREC_APP="$(cd "$app" && pwd)"
  bash app/scripts/release-devid.sh
fi
exec bash app/scripts/release-publish.sh "$VER" "$SHA"
