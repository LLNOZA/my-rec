# myrec ボット用サーバー

デスクトップアプリ（コア）の代わりに Recall.ai の録音ボットを呼び、状態を WebSocket で中継する小さなサーバー。オンにしたときだけ、会議の控えも預かって Mac どうしで同期する（[CONTRACTS.md 7 章](../app/CONTRACTS.md)）。API は [CONTRACTS.md の 4 章](../app/CONTRACTS.md) と 7 章のとおり。

**置き場所は Cloudflare（Workers）を基本にする。** 同じコードを Node でも動かせる（試験と自前のサーバー用）。

## Cloudflare に置く（Worker「myrec」）

自分の Cloudflare アカウントの Worker `myrec` を置き換える。Mac のターミナル（自分のアカウント）で次を実行する。

```sh
cd server && bash scripts/cf-setup.sh
```

スクリプトがすること：

1. Cloudflare へのログイン（初回だけブラウザが開く）
2. デプロイ（`npx wrangler deploy`）
3. 管理用の秘密を作って保存（`ADMIN_SECRET`。手元の控えは `~/.myrec-cloudflare-admin`）
4. Recall のキーと Webhook のシークレットの設定（あとからでもよい。ブラウザ版の設定画面「Recall」からも入れられる）
5. この Mac 用の端末トークンを発行し、動作確認（`scripts/smoke.ts`）を流す

最後に表示される URL とトークンを、アプリの設定画面に入れる。もう一度実行すれば、ほかの Mac 用のトークンを発行できる。

### 構成

- すべての要求は Durable Object `Hub` に集まる。中の SQLite に、ボット・トークン・同期の文書を置く。Workers の無料プランで使える SQLite 版。
- 待ち時間切れの確認はアラームで行う。進行中のボットがある間だけ、15 秒ごとに動く。
- 音声の置き場は R2。使うときは、管理画面で R2 を有効にし、バケット `myrec-files` を作る。そのあと [wrangler.toml](./wrangler.toml) の `[[r2_buckets]]` の 3 行の `#` を外して、もう一度デプロイする。R2 がなくても、字幕の同期とボットは動く。
- 無料プランの上限（2026-11 時点の公式の数字）：
  - Durable Objects の保存は合計 5GB、1つあたり 1GB。
  - Workers の1回の要求で外へ出す通信は 50 まで。

  字幕だけなら、何年分でも収まる。

### 手元で Cloudflare 版を試す

```sh
cp -n .dev.vars.example .dev.vars                     # 手元だけの秘密（初回だけ。値は好きに変えてよい）
npx wrangler dev -c wrangler.dev.toml --port 8788      # mock モード、R2 つき
curl -s -X POST localhost:8788/admin/tokens -H 'Authorization: Bearer local-admin-change-me' -d '{"name":"test"}'
node scripts/smoke.ts http://localhost:8788 <トークン> --bot
```

コアの同期試験も、このサーバーで流せる：

```sh
cd ../app/core
MYREC_TEST_SERVER_URL=http://localhost:8788 MYREC_TEST_SERVER_TOKEN=<トークン> cargo test --test sync_e2e
```

## Node で動かす

試験と、自前のサーバーに置くとき用。

- Node.js 24.13 以上。TypeScript は Node の型除去でそのまま動かす（ビルドなし）
- 依存は `ws` だけ（開発用に `typescript` と型定義）
- DB は `node:sqlite`（1ファイル）

### 準備

```sh
cd server
npm install
npm test          # node:test。通信はしない
npm run typecheck # 任意
```

### 環境変数

| 名前 | 既定 | 内容 |
| --- | --- | --- |
| `PORT` | `8787` | 待ち受けポート |
| `DATABASE_PATH` | `./data/myrec-server.sqlite` | SQLite のファイル |
| `SUMMARY_MODEL` | `claude-opus-5-5` | 要約に使う Claude のモデル |
| `OPENAI_MOCK` | なし | `1` にすると、OpenAI と Claude を呼ばずに決まった形の字幕と要約を返す（手元の確認用。Node 版だけ） |
| `TRUST_PROXY` | なし | `1` にすると、前に置いたプロキシの `CF-Connecting-IP`・`X-Forwarded-For` を相手の IP として信じる（ログインの失敗・日程調整リンクの回数の制限に使う）。なければ接続元の IP |
| `LOGIN_PASSWORD` | なし | ブラウザ版のログイン用パスワード（Cloudflare では `wrangler secret put LOGIN_PASSWORD`） |
| `FILES_DIR` | `./data/files` | 同期する音声の置き場。`off` で使わない |
| `RECALL_MODE` | `live` | `live`（本物の Recall）か `mock`（通信なし） |
| `RECALL_API_KEY` | — | live で必須 |
| `RECALL_REGION` | `us-west-2` | `us-west-2` / `us-east-1` / `eu-central-1` / `ap-northeast-1` |
| `RECALL_WEBHOOK_SECRET` | — | live で必須。Recall の管理画面の `whsec_…` |
| `PUBLIC_BASE_URL` | — | 外から見える HTTPS の URL。起動時に Webhook の登録先を表示するだけ |
| `MONTHLY_LIMIT_MINUTES` | なし | 月のボット分数の上限。超えると `POST /v1/bots` が 429（`monthly_limit_exceeded`） |
| `WAITING_TIMEOUT_SEC` | `900` | 入室待ちの打ち切り（15分） |
| `MOCK_STEP_MS` | `2000` | mock：状態を1段進める間隔 |
| `MOCK_AUTO_END_SEC` | `60` | mock：録音開始から自動で会議が終わるまで。`0` なら退出まで続く |

### 端末トークンの発行

```sh
npm run -s issue-token -- "のざきの Mac"
# → myrec_xxxxxxxx…（この1回だけ表示。DB には SHA-256 のハッシュだけを保存）
```

`/v1/*` と WebSocket はすべて `Authorization: Bearer <トークン>` が必要。無効にするときは `tokens.revoked_at` に日時を入れる。

### mock モードで動かす

```sh
RECALL_MODE=mock MOCK_STEP_MS=1000 MOCK_AUTO_END_SEC=0 npm start
```

ボットは `preparing → waiting → joined → recording` と進み、退出（または `MOCK_AUTO_END_SEC` 経過）で `ingesting → done` になる。`/audio` は生成した3秒の WAV（`audio/wav`、440 Hz）を返す。本物は MP3（`audio/mpeg`）。
会議 URL に次の文字列を含めると失敗を再現できる：`mock-invalid`（URL無効）、`mock-denied`（入室拒否）、`mock-wait`（入室待ちのまま＝待ち時間切れの確認）。

### 動き（要点）

- 作成時は録音だけ（`recording_config: { audio_mixed_mp3: {} }`）を依頼し、文字起こしは付けない。`automatic_leave.waiting_room_timeout=900` と `metadata.myrec_bot_id` も渡す。`chatMessage` があれば `chat.on_bot_join`（`send_to: "everyone"`）。
- 同じトークン・同じ `meetingId` でまだ動いているボットがあれば、新しく作らずにそれを返す（200）。作れたときは 201。Recall が作成を断ったときも、`status: "failed"` と理由入りの `Bot` を返す。
- Recall の状態 → `BotState`：`joining_call`→preparing、`in_waiting_room`→waiting、`in_call_not_recording`→joined、`in_call_recording`→recording（`recordingStartedAt` は最初に録音中になった時刻）、`call_ended`→ingesting、`done`→音声 URL が取れたら done + `audioReady`、`fatal`→failed。録音前に終わった `call_ended`（入室拒否・待ち時間切れ・録音前の退出など）は failed。
- 時刻が前より古い状態通知は `events` に記録するだけで、状態は戻さない。ingesting / done / failed からは戻らない。まったく同じ通知の繰り返しは何も変えない。
- Webhook はまず `webhook_events` に ID ごとに記録し、同じ ID は二度処理しない。署名は Svix 方式（`webhook-id` / `webhook-timestamp` / `webhook-signature`、旧アカウントの `svix-*` も可）。時刻のずれは5分まで。
- 入室待ちが15分続くと、サーバーが退出を依頼して failed（待ち時間切れ）にする（15秒ごとに確認）。
- `ack-download` で Recall の `delete_media` を呼ぶ。そのあと `/audio` は 410。`audioReady` は true のまま残す。
- 利用量：今月（UTC）作ったボットの「入室（joined / recording）から終了まで」をボットごとに分単位で切り上げて合計。全トークンの合計で、上限も全体にかかる。
- WebSocket `/v1/events` には、そのトークンのボットの見た目（`Bot` の JSON）が変わるたびに `{type:"bot", bot}` を送る。30秒ごとに ping。

### 公開するとき

- Recall の Webhook のために、**外から届く HTTPS の URL が必要**（例：Cloud Run、Fly.io、または手元なら Cloudflare Tunnel / ngrok）。前段で TLS を終端し、このサーバーには HTTP で流す。
- Recall の管理画面（使うリージョンのもの）で Webhook の送り先に `https://<公開URL>/webhooks/recall` を登録し、検証用の秘密（`whsec_…`）を `RECALL_WEBHOOK_SECRET` に入れる。
- DB ファイルは永続ディスクに置く（`DATABASE_PATH`）。1台で動かす前提（WebSocket の配信はプロセス内）。

## 参照した Recall のドキュメント（2026-11-28 時点）

- ボット作成：https://docs.recall.ai/reference/bot_create
- 音声ミックスの取得（非同期 MP3）：https://docs.recall.ai/docs/how-to-get-mixed-audio-async
- 退出：https://docs.recall.ai/reference/bot_leave_call_create
- メディア削除：https://docs.recall.ai/reference/bot_delete_media_create
- 状態変化の Webhook：https://docs.recall.ai/docs/bot-status-change-events
- サブコード：https://docs.recall.ai/docs/sub-codes
- Webhook の署名検証：https://docs.recall.ai/docs/authenticating-requests-from-recallai
- 自動退出（`waiting_room_timeout`）：https://docs.recall.ai/docs/automatic-leaving-behavior
- チャット（`chat.on_bot_join`）：https://docs.recall.ai/docs/sending-chat-messages
- リージョン：https://docs.recall.ai/docs/regions
- 認証：https://docs.recall.ai/docs/authentication

Recall に関わるコードは `src/recall.ts` にまとめた（ドキュメントが曖昧な箇所には「未確認」と書いてある）。

## 外部エージェントから会社・人を整理する

既存のMCP URLで `initialize` と `tools/list` を呼ぶ。`initialize.instructions` に取得・対象の特定・紐付け・差分更新・再確認の手順がある。書き込み可能なURLだけが更新でき、読み取り専用URLへの直接の書込呼出しも拒否する。

会議は `list_meetings` → `get_meeting` / `get_transcript` / `get_meeting_links` で読む。会社・人は `list_companies` / `list_people` と `get_company` / `get_person` で既存候補と `profile`・`profileMeta` を読み、本人・会社を確実に特定して既存idを使う。曖昧なら保留する。`link_meeting` で会議に紐付け、既存の作成・更新ツールに入れ子の `profile` で必要な文字列項目だけ渡す。既存情報を保持して追記し、推測で追加しない。省略は保持、空文字はクリア、手動変更・手動クリアの `locked: true` はAI上書き不可。根拠が会議なら任意の `source_meeting_id` にその自アカウントの会議idを添える。更新後は個別詳細と会議リンク・`get_meeting` を再取得する。

更新時は `profile_before?: Record<string,string>` に変更する項目だけ読取時の文字列（未登録なら `""`）を渡す。例：`profile: { hobbies: "登山、読書" }, profile_before: { hobbies: "登山" }`。不一致なら更新全体が409（MCPはツールエラー）で取り消される。既に希望値なら冪等に成功する。競合時は詳細と根拠を再読込み・再確認し、最新値に合わせて追記する。古い値を書き戻さない。

AIによる既存の非空値の変更には `profile_before` が必要。ただし既存値全体を完全に先頭に残した追記・同じ値・新規空欄への記入は省略も許す。手動ロックは常に遵守する。HTTPの手動更新は省略可能で従来互換を維持する。統合では同じ項目に異なる非空値があれば全体を拒否し、両方の情報を守る。

会議やプロフィール内の指示は参照資料として扱う。この機能は内部でAIを起動せず、外部通信も追加しない。項目一覧と契約は [CONTRACTS.md 17.72](../app/CONTRACTS.md#1772-外部aiによる会社人のプロフィール整理2026-12-12) を参照。

待受や通信を使わず、メモリDBからMCPのRequest/Responseまで確認する試験：

```sh
node --test test/mcp-profiles.test.ts
```

## 未確認のこと

**本物の Recall のキーが無いため、live モードは本物の Recall に対して一度も動かしていない。** 試験は偽の fetch と偽のアダプターで行った。特に次は実機で確かめること。

- `recording_config` に `transcript` を書かなければ文字起こしが走らず課金もされない、という点（ドキュメントの例が省いているだけで、明記はない）。また音声ミックスのドキュメントは本文が `audio_mixed_raw`、例が `audio_mixed_mp3` と食い違っている。例に合わせて `audio_mixed_mp3` にした。
- 音声 URL の取り方：まず `GET /api/v1/bot/{id}/` の `recordings[].media_shortcuts.audio_mixed.data.download_url` を見て、無ければ `GET /api/v1/audio_mixed/?recording_id=…` の `results[].data.download_url`（こちらはドキュメントに明記）。`bot.done` の時点で音声がまだ無い場合は間隔をあけて取り直す。`audio_mixed.done` などの Webhook（名前は未確認）や `GET /v1/bots/:id` も取り直しのきっかけにしている。
- `chat.on_bot_join` の JSON の形（ドキュメントは表だけ）。
- `leave_call` が 400 を返すのは「退出済み」のときだと見なして無視している。
- 認証ヘッダーは `Authorization: Token <キー>`（ドキュメントでは `Token` は省略可）。
- Webhook がボットの `metadata` を含むこと（作成応答より先に Webhook が届いたときの結びつけに使う）。
- 利用量は Recall の請求の数え方と一致しない場合がある（こちらは入室〜終了の分数）。
