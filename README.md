# myrec

会議の文字起こし・録音・要約を、自分で持てるサーバーで動かすアプリです。Mac アプリ・ブラウザ版・iPhone アプリが同じサーバーで同期します。

- **Mac アプリ：** 自分のマイクと、ブラウザ（Meet・Zoom など）の音を分けて文字にします。Mac 内蔵の音声認識なら無料で、端末の中だけで処理します。
- **録音ボット：** 会議の URL を渡すと、ボットが参加して録音します（Recall）。
- **要約・AI に聞く：** 会議の内容から、決まったこと・次にやることをまとめます（Claude）。
- **サーバー：** Cloudflare Worker 1 つ（Durable Object の SQLite）。自分の Cloudflare アカウントに置きます。

**English:** myrec is a self-hostable meeting transcription app. The Mac app transcribes your microphone and the meeting audio from your browser as separate tracks (on-device with Apple's speech recognition, or with OpenAI), a recording bot can join calls via Recall, and summaries are generated with Claude. A single Cloudflare Worker syncs meetings between the Mac app, the web version and the iPhone app.

**貢献 / Contributing:** PR・issue を歓迎します。手元での動かし方と PR の出し方は [CONTRIBUTING.md](./CONTRIBUTING.md) にあります。小さく始めるなら [`good first issue`](https://github.com/LLNOZA/my-rec/labels/good%20first%20issue) から。 / PRs welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) to get started.

## 設計の決定（2026-11-28）

myrec は、tl;dv や Tactiq の代替を目指すデスクトップアプリ。ブラウザ拡張は使わない。開始・停止と会議履歴はアプリに集約する。

- 会議ごとに「文字起こしを開始」と「録音ボットを呼ぶ」を独立して操作する。片方だけでも両方でも使え、途中で追加したり、それぞれ単独で停止したりできる。
- 文字起こしでは、自分のマイクとブラウザ音声を別入力として取得し、混ぜずにそれぞれ文字にする。エンジンは **Mac 内蔵**（無料・端末内で処理。macOS 14〜25 は従来の音声認識、26 以降は新しい音声認識）と **OpenAI の `gpt-transcribe`** から選べ、会議ごとに変えられる。発言が一区切りしてから字幕を表示し、確定時刻を付けて保存する。履歴には「自分」と「ブラウザ音声」を発言順に表示し、ブラウザ内の複数参加者は一括して扱う。
- ブラウザ音声は、選んだブラウザのプロセスの音だけを取得する（Core Audio のプロセスタップ）。画面全体の音を取る方式とは異なり、他のアプリの音は入らない。同じブラウザの別タブの音は入る。
- 対応 OS は **macOS 14.2 以降のみ**（2026-11-28 に Windows を対象外にした）。
- 録音ボットは Recall に会議 URL を指定して呼び、実際の録音開始から保存する。ボットだけを使う場合は ASR を行わない。
- 両方を使う場合は、テキストと録音を同じ会議履歴にまとめ、二重に文字起こししない。

## 手元の設定（.env.local）

サーバーの URL はリポジトリに書かない。`.env.example` をリポジトリ直下に `.env.local` として写し（`.gitignore` 済み）、自分の Worker の URL を入れる。

```
MYREC_SERVER_URL=https://myrec.<あなたのサブドメイン>.workers.dev
```

ビルドのときに読まれ、Mac アプリ・画面（`app/ui`）・iPhone アプリの「既定のサーバー」と、Mac アプリの自動更新の確かめ先（`<URL>/updates/latest.json`）になる。`app/scripts/publish-update.sh` の配る先もここから決まる。入れないでビルドすると既定のサーバーは空になり、ログイン画面で URL を入れて使う。

## Cloudflare のデプロイ先

- Cloudflare の Worker として動く（設定は [server/README.md](./server/README.md)）。
- ここに置くのは録音ボット用 API（[server/](./server/)）。文字起こしと会議履歴の元データはデスクトップアプリ（各 Mac の SQLite）が持つ。
- 設定でオンにしたときだけ、同じ API に会議の控えを置いて、ほかの Mac と同期する。音声も置くときは R2 を使う（[CONTRACTS.md 7章](./app/CONTRACTS.md)）。
- 2026-11-28 に、ボット用サーバー（Workers 版、Durable Object の SQLite を使う）を Worker `myrec` に置き換えてデプロイした。本番で接続・トークン・同期の読み書きを確認済み。Recall のキーと R2 はまだ設定していないため、ボットは「キー未設定」と断り、音声の同期は使えない。
- **ブラウザ版：** 自分の Worker の URL（`.env.local` の `MYREC_SERVER_URL`）で、端末トークンを入れて使う。Mac アプリとほぼ同じことができる。会議の閲覧・検索・手直し・書き出し、録音ボット、リアルタイムの文字起こし（自分のマイクと共有したタブの音を分けて、OpenAI で）。設定画面から OpenAI と Recall のキーも入れられる。Mac だけの機能は、Mac 内蔵の音声認識・カレンダー・タブから URL（[CONTRACTS.md 8章](./app/CONTRACTS.md)）。
- 設定の追加やトークンの追加発行は、Mac のターミナルで `cd server && bash scripts/cf-setup.sh` を実行する。手順は [server/README.md](./server/README.md#cloudflare-に置くworkermyrec)。

## 0.1.1 で足したもの（2026-11-29）

- **要約**：会議の字幕・メモ・印から、決まったこと・課題・次にやることを作る（Claude の API。キーはブラウザ版の設定「Claude」で入れる。Mac・ブラウザ版・iPhone で同じものが見える）。
- **単語登録**：社名・人名などを登録して、音声認識と要約の表記を寄せる。**検索と置換**で、すでにある字幕もまとめて直せる。
- **⌃⌥M**：記録中の今の場面に印を付ける。
- **自動更新**：Mac アプリが新しい版を見つけ、「更新して再起動」で入れ替える。

サーバーに新しい API（`/v1/summarize`・`/v1/vocabulary`）があるので、**Cloudflare へのデプロイが要る**。くわしくは [app/CONTRACTS.md の 15・16章](./app/CONTRACTS.md)。

## iPhone アプリ

[ios/](./ios/) に、SwiftUI の iPhone アプリがある（2026-11-29）。目の前の会議の録音と文字起こし、録音ボット、会議の閲覧・検索・手直しができ、同じサーバーで Mac アプリ・ブラウザ版と同期する。シミュレータで通しの動作を確認済みで、実機のマイクでの確認はまだ。くわしくは [ios/README.md](./ios/README.md)。

## 60分の API 料金概算

| 利用方法 | 料金 |
| --- | ---: |
| 文字起こしのみ（Mac 内蔵） | $0 |
| 文字起こしのみ（OpenAI） | $0.54（約86円） |
| 標準 Recall 録音のみ | $0.50（約80円） |
| Mac 内蔵 + 録音 | $0.50（約80円） |
| OpenAI + 録音 | $1.04（約166円） |

OpenAI は、自分のマイクとブラウザ音声の2系統をそれぞれ60分送信し、音声合計120分 × $0.0045／分で計算。録音は標準ボット60分、為替は1ドル＝159.34円を想定。

出典：

- [OpenAI: GPT Transcribe](https://developers.openai.com/api/docs/models/gpt-transcribe)
- [Recall.ai: Pricing](https://www.recall.ai/pricing)
- [日本銀行：外国為替市況（2026年11月27日）](https://www.boj.or.jp/statistics/market/forex/fxdaily/fxlist/fx261127.pdf)

## 設計書とワイヤー

- [設計書（完成形）](./設計書.md) では、全体構成、音声の取得、文字起こしの2つのエンジン、録音ボット、データの保存、障害時の復旧、試験の方法を定めている。実機で確かめる必要がある6点は16章にまとめた。
- [ワイヤー](./ワイヤー/) には、ホーム・会議中・会議の詳細・状態とエラー・設定の5画面の画像と、全画面を1ページにまとめた [ワイヤー.html](./ワイヤー/ワイヤー.html) がある。

## 既存プロジェクトの設計参考資料


## ライセンス

[GNU Affero General Public License v3.0](./LICENSE)（AGPL-3.0-only）。改造したものを配る、またはサーバーとして人に使わせる場合は、そのソースも同じライセンスで公開する。
