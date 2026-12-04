#!/bin/bash
# Cloudflare（Workers）にボット用サーバーを置いて、この Mac 用の端末トークンを発行する。
# 使い方:  cd /Users/Shared/project_share/myrec/server && bash scripts/cf-setup.sh
# 何度実行してもよい（2回目以降はコードの更新と、トークンの追加発行だけになる）。
set -euo pipefail
cd "$(dirname "$0")/.."
ADMIN_FILE="$HOME/.myrec-cloudflare-admin"

echo "== 1/5 準備"
[ -d node_modules/wrangler ] || npm install
if npx wrangler whoami 2>&1 | grep -qi "not authenticated"; then
  echo "ブラウザで Cloudflare にログインしてください（Worker を置くアカウント）"
  npx wrangler login
fi

echo "== 2/5 デプロイ（Worker「myrec」を置き換えます）"
OUT=$(npx wrangler deploy 2>&1 | tee /dev/stderr)
URL=$(echo "$OUT" | grep -Eo 'https://[a-z0-9.-]+\.workers\.dev' | head -1)
[ -n "$URL" ] || { echo "公開 URL が読み取れませんでした。上の出力を確認してください"; exit 1; }

echo "== 3/5 管理用の秘密"
if [ -s "$ADMIN_FILE" ]; then
  ADMIN=$(cat "$ADMIN_FILE")
  echo "保存済みのものを使います（$ADMIN_FILE）"
else
  ADMIN=$(openssl rand -hex 32)
  printf '%s' "$ADMIN" | npx wrangler secret put ADMIN_SECRET >/dev/null
  umask 077; printf '%s' "$ADMIN" > "$ADMIN_FILE"
  echo "作成して Cloudflare と $ADMIN_FILE に保存しました"
  sleep 5
fi

echo "== 4/5 Recall のキー（録音ボットを使うとき）"
read -r -p "Recall の API キーをいま設定しますか？ [y/N] " yn
if [[ "$yn" =~ ^[Yy] ]]; then
  echo "API キーを貼り付けて Enter（画面には出ません）"; npx wrangler secret put RECALL_API_KEY
  echo "Webhook の署名用シークレット（whsec_ で始まる値）を貼り付けて Enter"; npx wrangler secret put RECALL_WEBHOOK_SECRET
  read -r -p "Recall のリージョン [us-west-2]: " region
  [ -z "$region" ] || echo "※ リージョンを変えるときは wrangler.toml の RECALL_REGION を $region にして、もう一度このスクリプトを実行してください"
  echo "Recall の管理画面に、この Webhook URL を登録してください: $URL/webhooks/recall"
else
  echo "あとで設定できます（もう一度このスクリプトを実行）。それまで同期は使え、ボットは「キー未設定」と表示されます"
fi

echo "== 5/5 この Mac の端末トークン"
NAME=$(scutil --get ComputerName 2>/dev/null || hostname)
TOKEN=""
for i in 1 2 3 4 5 6; do
  RES=$(curl -s -X POST "$URL/admin/tokens" -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" -d "{\"name\":\"$NAME\"}" || true)
  TOKEN=$(printf '%s' "$RES" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
  [ -n "$TOKEN" ] && break
  sleep 5
done
[ -n "$TOKEN" ] || { echo "トークンを発行できませんでした: $RES"; exit 1; }
node --disable-warning=ExperimentalWarning scripts/smoke.ts "$URL" "$TOKEN" || true

cat <<MSG

できました。myrec の設定画面「録音ボット」に、次の2つを入れて「変更を保存」してください。
  サーバーの URL : $URL
  端末トークン   : $TOKEN
クラウド同期を使うときは「クラウド同期」にもチェックを入れてください。
ほかの Mac 用のトークンは、このスクリプトをもう一度実行すると発行できます。
MSG
