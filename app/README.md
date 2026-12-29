# myrec アプリ（実装）

対応 OS は macOS 14.2 以降のみ（Windows は対象外）。

[設計書](../設計書.md) の実装。部品のつなぎ方は [CONTRACTS.md](./CONTRACTS.md)。

| 部品 | 場所 | 中身 |
| --- | --- | --- |
| コア | `core/` | Rust のライブラリ。会議・発言の保存（SQLite）、区切り（VAD）、送信キュー、2つのエンジン、回り込み判定、復旧、書き出し、ボット連携 |
| デスクトップアプリ | `src-tauri/` | Tauri 2。画面の命令をコアにつなぐ。メニューバー常駐、閉じても記録を続ける |
| 音声ヘルパー | `helper/` | Swift。ブラウザだけの音とマイクの取得、Mac 内蔵の音声認識、カレンダーの予定、ブラウザのタブから会議 URL（[README](./helper/README.md)） |
| 画面 | `ui/` | React + TypeScript。ワイヤー5画面（[README](./ui/README.md)）。同じ画面を `npm run build:web` でブラウザ版にする（CONTRACTS.md 8章） |
| ボット用サーバー | `../server/` | Recall の録音ボットの代理と、会議の控えの同期。Cloudflare Workers（Durable Object の SQLite と R2）に置く。同じコードを Node でも動かせる（[README](../server/README.md)） |

## ビルドと起動

前提：Xcode 26 以降、Rust（`rustup`）、Node.js 24。

```bash
cd app && npm install && npm --prefix ui install
```

開発（画面は http://localhost:5173 で自動起動）：

```bash
cd app && helper/build.sh && npx tauri dev
```

ふだん使っている myrec と分けて試すとき（CONTRACTS.md 17.92）：

```bash
cd app && helper/build.sh && MYREC_DATA_DIR=/tmp/myrec-trial npx tauri dev
```

配布用（`target/release/bundle/macos/myrec.app`）：

```bash
cd app && npx tauri build --bundles app
```

DMG は `dist-mac/myrec-0.1.0.dmg`（`hdiutil create -volname myrec -srcfolder target/release/bundle/macos/myrec.app -format UDZO dist-mac/myrec-0.1.0.dmg`）。

## 試験

| 対象 | コマンド | 結果（2026-11-28） |
| --- | --- | --- |
| コア | `cargo test -p myrec-core` | 32件すべて成功 |
| 　うち結合試験 | `tests/pipeline.rs` | 音声 → VAD → キュー → 発言の順序と時刻、重複なし、再送、致命的エラーから OpenAI への切り替え、回り込みの非表示、強制終了からの復旧、手直しの保護 |
| 　うち実ヘルパー | `tests/real_helper.rs` | 本物のヘルパーと Mac 内蔵（SpeechAnalyzer）で5発言を正しい話者・順序で文字化。マイクの許可がないときは通知を出して続行 |
| 　うちボット | `tests/bot_e2e.rs` | 本物のサーバー（mock モード）で、接続確認・利用量・呼ぶ → 入室待ち → 入室済み → 録音中 → 終了 → 録音の保存 → Recall 側の削除依頼。入室拒否の通知 |
| 　うち追加機能 | `tests/features.rs` | 予定の1分前の通知（1回だけ）、予定から会議を作って開始、手元の音声の自動削除、古い設定ファイルの読み込み、スリープによる中断の記録 |
| 　うちクラウド同期 | `tests/sync_e2e.rs` | 2台の Mac で同期する。会議・発言・中断・音声が届く。手直しと題名の変更が双方向に届く。同時に直しても両方残る（衝突 → 合わせて送り直す）。削除で相手からも音声からも消える。未設定のときの案内。Node 版と、手元の Cloudflare 版（wrangler dev）の両方で成功 |
| 　うちブラウザ版から | `tests/sync_e2e.rs` | ブラウザで作った会議（ボットの録音だけ）が Mac に届き、録音をクラウドから取ってこられる |
| サーバー | `cd ../server && npm test` | 27件すべて成功（同期4件、署名つき URL と録音の保存2件を追加） |
| ブラウザ版 | headless Chrome で操作（手元の Cloudflare 環境と本番） | ログイン（違うトークンは断る）、一覧と検索、字幕の手直しがサーバーに届く（版が上がる）、ボットを呼ぶ → 録音 → R2 に保存 → 署名つき URL で再生、設定、スマホ幅。本番ではキー未設定のボットを分かる言葉で断り、空の会議を残さない |
| サーバー（Cloudflare 版） | `npx wrangler dev -c wrangler.dev.toml` ＋ `node scripts/smoke.ts <URL> <トークン> --bot` | 同期・音声（R2）・模擬ボット・WebSocket・Webhook の署名がすべて成功。Recall のキーがない本番相当の設定でも、同期が動き、ボットは「キー未設定」と断ることを確認 |
| ヘルパー（mac） | `helper/test.sh` | 28件成功、9件は許可が必要なため未実施 |
| 画面 | `npm --prefix ui run build` | 型エラーなし |

## 2026-11-29 に足したもの（0.1.1）

| 機能 | 中身 | 確かめたこと |
| --- | --- | --- |
| 要約 | 会議の「概要」に「要約を作る」。字幕・メモ・印を Claude（Anthropic の API）に送り、決まったこと・課題・次にやることを作る。キーはブラウザ版の設定「Claude」で入れる。各項目の時刻を押すと、根拠の場面へ移る。設定で「会議を終えたら要約を作る」（既定オフ） | サーバーの試験 5 件、コアの結合試験（模擬の要約）、ブラウザ版で作成と作り直し。Claude の API へは、でたらめなキーで「キーが正しくない」と返るところまで確認。**本物のキーでの要約はまだ** |
| 単語登録 | 設定「単語登録」。音声認識のヒントと要約に使う。ログイン中は、ブラウザ版・iPhone と同じ一覧 | 2 台の Mac で同じ一覧になる試験。ヒントつきで Mac 内蔵（SpeechAnalyzer）が動く。**ヒントで誤変換が減るかは未確認** |
| 検索と置換 | 会議の「字幕」タブ。語をまとめて直す | ブラウザ版で置換と「手直し済み」の印 |
| 印のショートカット | ⌃⌥M で、記録中の今の場面に印を付ける（ほかのアプリを使ったまま） | コードのみ。**実際のキー操作は未確認** |
| 自動更新 | 設定「アップデート」。起動時と 6 時間ごとに確かめ、「更新して再起動」で入れ替える | 手元で 0.1.0 → 0.1.1 の入れ替えと再起動（署名の確認つき）。**本番の配布先と、/Applications に入れたアプリではまだ** |
| 終了のしかた | ⌘Q・「myrec を終了」で、開いたままの会議を終わりにする | コアの試験 |

決まりごとは [CONTRACTS.md の 15・16章](./CONTRACTS.md)、配り方は [RELEASE.md](./RELEASE.md)。

## 確かめていないこと

- **実際のマイクとブラウザの音。** 開発に使った環境は画面のない別アカウントで、macOS の許可ダイアログを出せない。画面にログインしているアカウントで [spikes/run-tests.sh](../spikes/run-tests.sh) と `helper/test.sh` を実行すると確かめられる。
- **画面上での実際の操作。** 同じ理由で、アプリの窓を目で見ていない（起動してヘルパーとつながり、DB を作るところまでは確認）。画面はブラウザで mock を相手に確認済み（`ui/screenshots/`）。
- **OpenAI**（API キーがない）と **本物の Recall**（API キーがない）。どちらも作りと試験（偽物の相手）はできている。
- **本番の Cloudflare でのボット。** サーバーはデプロイ済みで、同期は本番で確認した。Recall のキーが未設定のため、本物のボットはまだ呼べない。
- **従来の音声認識（macOS 14〜25）。** 許可が必要なため未確認。

## 設計書から変えた点・まだ作っていないもの

設計書から変えた点は [CONTRACTS.md の5章](./CONTRACTS.md) にまとめた（Swift の別プロセス、WebRTC VAD、端末トークン、node:sqlite、停止後の音声は AAC の .m4a）。

まだ作っていない・確かめていないもの：

| 項目 | 状態 | 必要なもの |
| --- | --- | --- |
| 実際のマイクとブラウザの音、カレンダー、タブの URL、従来の音声認識 | 作ってあるが未確認 | 画面にログインしているアカウントで許可を出して試す（`spikes/run-tests.sh`、`helper/test.sh`、アプリ本体） |
| OpenAI | 作ってあるが未確認 | API キー |
| Cloudflare への本番デプロイ | 済み（2026-11-28。同期の読み書きを本番で確認） | — |
| 本物の Recall | 作ってあるが未確認 | Recall の API キー（デプロイ後に `cf-setup.sh` で設定） |
| 音声のクラウド保存 | 作ってあるが本番は未設定 | Cloudflare で R2 を有効にし、バケット `myrec-files` を作る |
| Google / Apple のログイン | 未実装（今は端末トークン） | OAuth のクライアント登録 |
| 署名と公証、自動更新 | 未実装（今はアドホック署名） | Apple Developer ID |
| VAD を Silero に替える | 未実装（WebRTC VAD で動作） | 実際の会議で区切りの精度が足りないと分かったら |
