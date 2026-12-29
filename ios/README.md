# myrec iPhone アプリ

目の前の会議を iPhone で録音して文字にし、Mac アプリ・ブラウザ版と同じ会議の一覧に並べる。対応は iOS 17 以降。

## 方式：SwiftUI のネイティブ（2026-11-29 に決定）

ブラウザ版（iPhone 対応済み）を包む方式と比べて、ネイティブにした。

| 比べた点 | ネイティブ | ブラウザ版を包む |
| --- | --- | --- |
| 画面を消したあとの録音 | 続く（バックグラウンドの音声） | 止まる |
| 端末内の音声認識（無料・音声を外に送らない） | 使える | 使えない（OpenAI だけ） |
| 電話などで止まったあとの再開 | 自分で扱える | 扱えない |
| 作る量 | 多い | 少ない |

会議の録音は、画面を消したまま 1 時間続くのがふつうなので、上の 2 行が決め手。

## できること

- **ログイン：** Mac アプリ・ブラウザ版と同じメールアドレスとパスワード（`POST /v1/login`）。端末トークンはキーチェーンに置く。
- **会議の一覧と検索：** ほかの端末の会議も同期で並ぶ。題名と発言から探せる。下に引くと同期する。
- **会議の詳細：** 字幕の閲覧と手直し（版を 1 上げ、元の文を履歴に残す）、名前の変更、テキストの書き出し、削除、録音の再生（発言を右へスワイプすると、そこから再生）。
- **録音と文字起こし：** マイクを 16kHz で取り込み、Mac アプリと同じ決まりで発言ごとに区切って文字にする。全体は m4a で残し、終わったらクラウドに送る。
  - エンジンは **iPhone 内蔵**（端末の中で処理。無料）と **OpenAI**（サーバー経由の `POST /v1/transcribe`）から設定で選ぶ。
  - 画面を消しても、ほかのアプリを開いても録音は続く。
  - 電話などで止まった間は「中断」として文書に残し、戻ったら再開する。
  - 録音の途中でアプリが終わったら、次の起動でその会議を「中断」として閉じる。
- **録音ボット：** 会議 URL を入れて呼ぶ・退出させる。終わったら録音をクラウドに移す（ブラウザ版と同じ流れ）。
- **要約：** 詳細の「要約を作る」で、決まったこと・課題・次にやることを作る（字幕の文を、サーバー経由で Claude に送る）。項目を押すと、その場面から再生する。Mac・ブラウザ版で作った要約も見える。
- **次にやること・メモ（17.85・17.88）：** 詳細で、宿題を済みにする・直す（担当・期限）・足す・消す。メモを書く。「決まったこと・やること」などのボタンか、書いてほしいことを打つと、AI の下書きがメモの末尾に入る（録音中の画面の「メモ」からも）。
- **取り込み（17.90）：** 一覧の右上から、録音（m4a・mp3・wav）か文字起こし（txt・md・srt・vtt・貼り付け）を終わった会議として入れる。
- **印：** 録音中に「印をつける」。詳細に並び、要約にも使われる。
- **単語登録と検索と置換：** 設定「単語登録」（Mac・ブラウザ版と同じ一覧。iPhone 内蔵の認識にもヒントとして渡す）。詳細のメニュー「検索と置換」で、字幕の語をまとめて直す。
- **同期：** 画面が前にある間は 15 秒ごと、変更したときはすぐ。衝突したら取り込んで合わせ直す（発言は版の大きい方、題名は手元）。

- **画面は 4 つのタブ（2026-12-02、会社・人は 2026-12-12）：** 「会議」「AI に聞く」「カレンダー」「会社・人」。Mac アプリ・ブラウザ版の左のメニューと同じ。
- **一覧の要約：** 会議名の下に、要約の概要（なければ要約・議事メモ）の頭を 2 行。
- **AI に聞く（すべての会議）：** `POST /v1/ask-all`。答えの「#1 13:28」を押すと、その会議のその場面（録音があれば、そこから再生）を開く。やりとりはこの iPhone に 40 件まで残す。
- **会議の詳細に足した欄：** 議事メモ（Markdown の見出しを太字に。「議事メモを送る」）、キャプチャの画像（押すと全画面。そこから 1 枚ずつ消せる）、前提・議題（AI に伝える。`prep`）、AI に聞く（この会議。`POST /v1/ask`、やりとりは `qa` に残して同期）。メニューの「単語を登録して直す」（単語登録に足し、`POST /v1/term-fix` が見つけた聞き間違いを字幕で直す）。
- **カレンダー（Google と直接つないだアカウント）：** 週の並び（月曜はじまり）と、その日の時間割（重なる予定は横に並べる・今の時刻に線・左右に払うと前後の日）。同じ予定は 1 つにまとめる。カレンダーごとに出す・隠す（この iPhone に覚える）、「Google アカウントをつなぐ」（Safari で Google の許可）。予定の詳細から「参加してボットを呼ぶ」「参加だけする」「この予定で録音を始める（対面）」「記録を開く」「共有用にコピー」（題名・日時・会議 URL・場所）、招かれた予定の出欠（はい・未定・いいえ）、「Google カレンダーで開く」。予定から始めた記録には、予定との結び付け（`calendarEvent`）と参加者が入る。予定の作成・変更・削除は、まだ Mac アプリ・ブラウザ版から。

## できないこと

- **オンライン会議の相手の声を iPhone で直接録ること。** iOS では、ほかのアプリの音を取れない。オンライン会議は録音ボットを使う。
- 話者の区別（対面の録音は、全員を 1 人として扱う）、予定の作成・変更・削除、会議の見張り（ほかのアプリの音は見えない）、ユーザー管理、サーバーのキーの設定（ブラウザ版で行う）。

## 作り

| ファイル | 中身 |
| --- | --- |
| `myrec/AppModel.swift` | 手元の保存、同期、ログイン、録音の進行、録音ボット |
| `myrec/Doc.swift`・`JSON.swift` | 会議の文書（CONTRACTS.md 7.2）。知らない項目も落とさず持つ |
| `myrec/Recorder.swift` | マイクの取り込み、m4a の保存、中断と再開 |
| `myrec/VAD.swift` | 発言の区切り（`app/ui/src/capture/vad.ts` と同じ決まり） |
| `myrec/Transcriber.swift` | iPhone 内蔵と OpenAI |
| `myrec/Digest.swift`・`MemoTodo.swift` | 次にやることの書き戻し（`app/ui/src/digest.ts` と同じ決まり）、メモと AI の下書き |
| `myrec/ImportText.swift`・`ImportView.swift` | 文字起こしの読み取り（`app/ui/src/importText.ts` と同じ決まり）、録音のファイルの区切り、取り込みの画面 |
| `myrec/*View.swift`・`MyrecApp.swift` | 画面（ログイン、一覧、録音中、詳細、設定） |
| `project.yml` | XcodeGen の定義。`myrec.xcodeproj` はここから作る |

サーバーと Mac アプリのコードは変えていない。ログインは `client: "web"` として入る（OpenAI のキーそのものは受け取らず、文字起こしはサーバーに頼む）。

## ビルドと試験

前提：Xcode 26、XcodeGen（`brew install xcodegen`）。

```bash
cd ios && xcodegen generate && open myrec.xcodeproj
```

単体テスト（区切り、文書の手直しと合わせ方、JSON、ULID）：

```bash
cd ios && xcodebuild -project myrec.xcodeproj -scheme myrec -destination 'platform=iOS Simulator,name=iPhone 17' -derivedDataPath build CODE_SIGNING_ALLOWED=NO -only-testing:myrecTests test
```

通しのテスト（手元のサーバーを mock モードで動かして、画面を自動で操作する）：

```bash
cd server && DATABASE_PATH=/tmp/myrec-ios/s.sqlite FILES_DIR=/tmp/myrec-ios/files RECALL_MODE=mock OPENAI_MOCK=1 LOGIN_PASSWORD=local-dev-pass PORT=8791 node --disable-warning=ExperimentalWarning src/main.ts
```

```bash
cd ios && TEST_RUNNER_MYREC_SERVER=http://localhost:8791 TEST_RUNNER_MYREC_PASSWORD=local-dev-pass xcodebuild -project myrec.xcodeproj -scheme myrec -destination 'platform=iOS Simulator,name=iPhone 17' -derivedDataPath build CODE_SIGNING_ALLOWED=NO -only-testing:myrecUITests test
```

通しのテストは、いくつかの会議があることを前提にしている。先に入れておく：

```bash
node ios/seed-mock.mjs http://localhost:8791 local-dev-pass
```

Mac と iPhone のビルドと試験は、`app/`・`ios/`・`server/` を変えたプルリクエストで GitHub Actions（`.github/workflows/apple.yml`）でも動く。

## 確かめたこと（2026-11-29、iPhone 17 のシミュレータ、iOS 26.5）

- 単体テスト 8 件が成功。
- 通しのテストが成功（[screenshots/](./screenshots/)）：
  - ログイン画面からサーバーとパスワードを入れて入る。
  - ほかの端末が作った会議が一覧に出る。詳細で字幕を直すと、サーバーの文書の版が上がり、履歴が残る。
  - 「要約を作る」で要約が出る（サーバーは模擬の要約）。録音中に「印をつける」と数が増える。
  - 録音ボットを呼ぶ → 録音中 → 退出 → 録音済み。録音がサーバーの置き場に移る。
  - 録音を始める → 終える。会議が一覧に増え、m4a がサーバーに届き、文書の `audio` に入る。

## 確かめていないこと

- **実機のマイクと文字起こし。** シミュレータには音が入らないので、字幕が出るところは見ていない（区切りは単体テストで確認）。
- **iPhone 内蔵の日本語の音声認識が、端末内で動くか。** 機種と iOS の版による。対応していなければ、その旨を出して OpenAI を勧める作りにしてある。
- **画面を消したままの長時間の録音、電話での中断と再開。** 実機でしか試せない。
- **OpenAI と本物の Recall、本番サーバー（Cloudflare）。** 手元の mock だけで確認した。
- **録音の再生。** 画面の操作までは自動で試していない。

## 実機で動かす・配るのに要るもの

- Xcode で `myrec` ターゲットの Signing にチーム（Apple Developer）を選ぶ。バンドル ID は `jp.myrec.ios`。
- TestFlight・App Store に出すには、App Store Connect でアプリを登録し、プライバシーの申告（マイク・音声認識・会議の内容をサーバーに送ること）を書く。
