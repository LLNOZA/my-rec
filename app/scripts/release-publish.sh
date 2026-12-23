#!/bin/bash
# 署名・公証済みの 3 点から、同じアカウントで自動更新と GitHub の配信を完了する。
# bash app/scripts/release-publish.sh <版> <main のコミット> [--check]
set -euo pipefail
VER="${1:?版を指定してください}"
SHA="${2:?コミットを指定してください}"
[[ "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$SHA" =~ ^[0-9a-f]{7,40}$ ]] || exit 2
case "${3:-}" in ""|--check) ;; *) exit 2 ;; esac
ROOT="${MYREC_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
cd "$ROOT"
DIST="${MYREC_DIST:-$ROOT/app/dist-mac}"
TAR="$DIST/myrec-$VER.app.tar.gz"; DMG="$DIST/myrec-$VER.dmg"; PKG="$DIST/myrec-$VER.pkg"
for f in "$TAR" "$DMG" "$PKG"; do [ -s "$f" ] || { echo "配布物がありません: $f"; exit 1; }; done
[ "${MYREC_ALLOW_UNSIGNED:-0}" != 1 ] || { echo "試験用の署名設定では公開できません"; exit 1; }
unset MYREC_SERVER_URL MYREC_UPDATES_BASE MYREC_UPDATES_DIR
g() { git -c safe.directory="$ROOT" -C "$ROOT" "$@"; }
g fetch -q origin main
SHA=$(g rev-parse --verify "$SHA^{commit}")
g merge-base --is-ancestor "$SHA" origin/main || { echo "指定コミットは main にありません"; exit 1; }
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
# 作業コピーが別ブランチでも、スクリプトは実行した版（パイプ経由なら origin/main）を使う。
TOOLS=origin/main
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "$ROOT/app/scripts/release-check.mjs" ]; then
  TOOLS=workspace
fi
mkdir "$DIST/.publishing" || { echo "別の配布が進行中です。中断後はロックを確認してください"; exit 1; }
WT=""
cleanup() {
  if [ -n "$WT" ]; then rm -rf "$WT"; fi
  rmdir "$DIST/.publishing"
}
trap cleanup EXIT
WT=$(mktemp -d "$DIST/.release.XXXXXXXX")
# 共有チェックアウトや開発用の public/ を使わず、指定したコミットを展開する。
g archive "$SHA" app server | tar -x -C "$WT"
test "$(node -p 'require(process.argv[1]).version' "$WT/app/src-tauri/tauri.conf.json")" = "$VER"
# 復旧時には配布スクリプトと Wrangler の保護処理だけを最新版から使える。
# 以前の見張りが git show ... | bash -s で呼んでも、別ブランチのコードを出さない。
for path in app/scripts/release-check.mjs app/scripts/publish-update.sh server/scripts/stage-updates.mjs; do
  if [ "$TOOLS" = workspace ]; then cp "$ROOT/$path" "$WT/$path"
  else g show "origin/main:$path" > "$WT/$path"; fi
done
if ! grep -q 'node scripts/stage-updates.mjs' "$WT/server/wrangler.toml"; then
  sed -i '' 's|^command = "rm -rf public/updates.*|command = "node scripts/stage-updates.mjs"|' "$WT/server/wrangler.toml"
fi
grep -q 'node scripts/stage-updates.mjs' "$WT/server/wrangler.toml"
grep '^MYREC_SERVER_URL=' "$ROOT/.env.local" > "$WT/.env.local"
CF=$(sed -n 's/^CLOUDFLARE_ACCOUNT_ID=//p' "$ROOT/.env.local" | tail -1 | tr -d '"')
if [ -n "$CF" ]; then export CLOUDFLARE_ACCOUNT_ID="$CF"; fi
verify() { node "$WT/app/scripts/release-check.mjs" "$1" "$VER" "$TAR" "$REPO" "$SHA" "$DIST"; }
spctl -a -t install "$PKG"
spctl -a -t open --context context:primary-signature "$DMG"
if [ "${3:-}" = --check ]; then verify all; exit 0; fi

# 署名済みの版を再公開しない。配信済みでもファイルの中身まで確認する。
plan=$(verify plan)
if [ "$plan" = deploy ]; then
  # 古い配布票による Worker の巻き戻しを防止する。復旧時は同じアプリ・サーバーに限る。
  g diff --quiet "$SHA" origin/main -- server/src app/ui/src server/package-lock.json app/src-tauri/tauri.conf.json ||
    { echo "main の本体がさらに進んでいます。最新版で配布してください"; exit 1; }
  KEY="${MYREC_UPDATER_KEY:-$HOME/.myrec/updater.key}"
  [ -r "$KEY" ] || { echo "このアカウントに自動更新の署名鍵がありません"; exit 1; }
  for dir in app app/ui server; do
    (cd "$WT/$dir" && npm ci --no-fund --no-audit)
  done
  (cd "$WT/app/ui" && npm run build:web)
  (cd "$WT" && MYREC_EXPECTED_VERSION="$VER" bash app/scripts/publish-update.sh "$TAR" --deploy)
  # 通常のサーバー配備も同じ署名済みアーカイブを使う。
  mkdir -p "$ROOT/server/updates"
  for file in "myrec-$VER.app.tar.gz" latest.json; do
    cp "$WT/server/updates/$file" "$ROOT/server/updates/.$file.$$"
    mv "$ROOT/server/updates/.$file.$$" "$ROOT/server/updates/$file"
  done
else
  verify update
fi
if ! gh release view "v$VER" -R "$REPO" >/dev/null 2>&1; then
  gh release create "v$VER" -R "$REPO" --target "$SHA" --title "myrec $VER" --notes "${MYREC_GH_NOTES:-myrec $VER}" "$DMG" "$PKG"
fi
verify all
echo "自動更新と GitHub の配信を確認しました: $VER"
