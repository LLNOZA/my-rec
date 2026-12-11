#!/bin/bash
# 署名・公証が済んだ版を、最後まで配る（CONTRACTS.md 16章）：ブラウザ版・サーバー（Worker）・自動更新・GitHub のリリース。
# release-devid.sh のあと、同じアカウントで続けて実行する。
# 使い方: bash app/scripts/release-publish.sh <版> <コミット>
#   <コミット>：その版をビルドした main のコミット。ブラウザ版とサーバーは、このコミットから作って出す
#              （手元のチェックアウトが別のブランチでも、そのコードは出さない）
#   MYREC_NOTES="…"      更新の画面に出す文（日本語）
#   MYREC_GH_NOTES="…"   GitHub のリリースの文（英語）
#   更新用の秘密鍵：MYREC_UPDATER_KEY、なければ ~/.myrec/updater.key、なければ /Users/Shared/myrec-secrets/updater.key
# 何度実行してもよい：すでにその版が配られていれば、その手順は飛ばす。
# 手元のチェックアウトが別のブランチ（このファイルがない）なら、main のものをそのまま流す：
#   git -C <リポジトリ> fetch origin && git -C <リポジトリ> show origin/main:app/scripts/release-publish.sh | MYREC_ROOT=<リポジトリ> bash -s <版> <コミット>
set -euo pipefail
VER="${1:?版を指定してください（例: 0.1.60）}"
SHA="${2:?コミットを指定してください}"
ROOT="${MYREC_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
DIST="$ROOT/app/dist-mac"
TAR="$DIST/myrec-$VER.app.tar.gz"; DMG="$DIST/myrec-$VER.dmg"; PKG="$DIST/myrec-$VER.pkg"
for f in "$TAR" "$DMG" "$PKG"; do [ -f "$f" ] || { echo "ありません: ${f}（先に release-devid.sh）"; exit 1; }; done

KEY="${MYREC_UPDATER_KEY:-}"
for k in "$HOME/.myrec/updater.key" "/Users/Shared/myrec-secrets/updater.key"; do
  [ -n "$KEY" ] || { [ -r "$k" ] && KEY="$k"; } || true
done
[ -n "$KEY" ] && [ -r "$KEY" ] || { echo "更新用の秘密鍵が読めません"; exit 1; }
export MYREC_UPDATER_KEY="$KEY"

SERVER_URL=$(sed -n 's/^MYREC_SERVER_URL=//p' "$ROOT/.env.local" | tail -1 | tr -d '"')
[ -n "$SERVER_URL" ] || { echo ".env.local に MYREC_SERVER_URL がありません"; exit 1; }
live_version() { curl -fsS "$SERVER_URL/updates/latest.json?t=$(date +%s)" | python3 -c 'import json,sys;print(json.load(sys.stdin)["version"])' 2>/dev/null || true; }

g() { git -C "$ROOT" -c safe.directory='*' "$@"; }
g fetch -q origin
g merge-base --is-ancestor "$SHA" origin/main || { echo "$SHA は origin/main にありません"; exit 1; }

# 1) そのコミットの作業コピー（依存と配る物の置き場は手元のものにつなぐ）
WT=$(mktemp -d)/myrec
# 片付けの trap は終了コードを 0 に変えてしまうことがある（set -u の失敗など）。最後まで来たときだけ 0 で終える
DONE=0
trap 'g worktree remove --force "$WT" >/dev/null 2>&1 || true; [ "$DONE" = 1 ] || exit 1' EXIT
g worktree add -q --detach "$WT" "$SHA"
ln -s "$ROOT/.env.local" "$WT/.env.local"
ln -s "$ROOT/app/node_modules" "$WT/app/node_modules"
ln -s "$ROOT/app/ui/node_modules" "$WT/app/ui/node_modules"
ln -s "$ROOT/server/node_modules" "$WT/server/node_modules"
mkdir -p "$ROOT/server/updates" "$ROOT/server/public"
ln -s "$ROOT/server/updates" "$WT/server/updates"
ln -s "$ROOT/server/public" "$WT/server/public"

# 2) ブラウザ版（Worker と一緒に出る）
(cd "$WT/app/ui" && npx vite build --mode web --outDir "$ROOT/server/public" --emptyOutDir)

# 3) 自動更新とサーバー
if [ "$(live_version)" = "$VER" ]; then
  echo "自動更新はもう $VER です（飛ばす）"
else
  (cd "$WT" && bash app/scripts/publish-update.sh "$TAR" --deploy)
  [ "$(live_version)" = "$VER" ] || { echo "配ったあとの latest.json が $VER ではありません"; exit 1; }
fi

# 4) GitHub のリリース
REPO=$(cd "$WT" && gh repo view --json nameWithOwner -q .nameWithOwner)
if gh release view "v$VER" -R "$REPO" >/dev/null 2>&1; then
  echo "GitHub の v$VER はもうあります（飛ばす）"
else
  gh release create "v$VER" -R "$REPO" --target "$SHA" --title "myrec $VER" --notes "${MYREC_GH_NOTES:-myrec $VER}" "$DMG" "$PKG"
fi

echo "公開しました: ${VER}（自動更新・サーバー・ブラウザ版・GitHub）"
shasum -a 256 "$PKG" "$DMG"
DONE=1
