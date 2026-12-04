# myrec-helper（音声ヘルパー）

マイクとブラウザの音を取り、Mac 内蔵の音声認識で文字にする子プロセス。カレンダーの予定とブラウザのタブから会議 URL も探す。コアとは標準入出力の JSON Lines でやり取りする（[CONTRACTS.md](../CONTRACTS.md) 2章・6.1）。

## ビルドと試験

```sh
./build.sh   # → build/myrec-helper.app（arm64 + x86_64、macOS 14.2 以降、アドホック署名）
./test.sh    # プロトコル試験。PASS / FAIL / SKIP（許可がなく確かめられない）を表示
```

コアは `build/myrec-helper.app/Contents/MacOS/myrec-helper` を直接起動し、stdin/stdout をパイプでつなぐ。stderr は人が読む用のログ（時刻つき）。

## ファイル

| ファイル | 中身 |
| --- | --- |
| `Sources/main.swift` | 命令の受付、一覧（マイク・ブラウザ）、取得の開始と停止 |
| `Sources/Output.swift` | stdout への直列の書き出し（1行1 JSON）、ログ |
| `Sources/Chunker.swift` | AVAudioConverter で 16kHz モノ s16le にして 100ms ずつ送る。`mono_ns` は各バッファーのホスト時刻から求める |
| `Sources/BrowserTrack.swift` | プロセスタップ + 非公開の集約機器。2秒ごとに対象を見直す |
| `Sources/MicTrack.swift` | AVAudioEngine のマイク入力（エコー除去は任意、機器は uid で選べる） |
| `Sources/Speech.swift` | legacy（SFSpeechRecognizer）と analyzer（SpeechAnalyzer、macOS 26+） |
| `Sources/Meeting.swift` | 会議 URL の判定（`matchMeetingURL`）、カレンダー（EventKit、`list_events`）、ブラウザのタブ（AppleScript、`find_meeting_url`） |
| `Sources/Disclaim.swift` | 起動時に自分を「責任を放棄した子」として起動し直す（下の「許可の扱い」） |

## プロトコルの補足

契約どおりに作った。契約に書かれていない部分は、次のように決めた。

- **`ready`** は起動直後に命令を待たずに1回出す。`hello` には `ready` と同じ項目を持つ `ack` を返す。
- **`start_capture`**：2系統それぞれの `track_state` を出してから `ack` を返す。取得中に再度送ると、前の取得を止めて（`stopped` を出して）から始め直す。
- **ブラウザの対象プロセスがない**ときは `track_state failed`（`no process for …`）を出すが、**2秒ごとの見直しは続け**、対象が現れたらタップを作って `running` を出す（会議に入る前に取得を始めても、あとから音が取れる）。同じ状態は繰り返し出さない。
- 出力機器が変わったときもタップを作り直す。マイクは機器の抜き差しなどで構成が変わると作り直し、指定の機器がなければ既定のマイクに切り替える（`log` で知らせる）。
- **途切れ**：入力の時刻が 40ms 以上跳んだら、100ms に満たない端数を捨てて詰め直す（欠けはコアが無音として扱う）。
- **`stop_capture`**：動いていた系統に `stopped` を出してから `ack`。失敗していた系統には出さない。
- **`transcribe`**：`seconds` は処理にかかった秒数。同時に何件でも受け付ける。音声が検出されなかった場合（legacy）は空文字の `ack`。`engine:"auto"` は macOS 26 以降でも `SpeechTranscriber.isAvailable` が偽なら legacy を使う（Rosetta で x86_64 版を動かしたときなど）。
- **`engine_health`** の analyzer には `assets`（`installed` / `not_installed` / `downloading`）を足した。`not_installed` でも `ok:true`（初回の `transcribe` でダウンロードする）。legacy は許可が未決定ならここで許可を求める。
- **`list_browsers`** の各項目に `audio_processes`（Core Audio 上の対象プロセス数）を足した。`running` は、アプリ本体が動いているか、音のプロセスがあれば真。Safari は共有プロセスが常にいるので、Safari 本体が動いているかで判断する。Safari だけ `note` を付ける。
- **`shutdown`**：取得を止めて `ack` を返し、すぐ終了する（走っている認識は待たない）。**stdin が閉じた**ときは、取得を止め、走っている認識を最大30秒待ってから終了する。
- 壊れた JSON や `id` のない行には応答できないので、`log`（level `error`）を出して読み飛ばす。知らない命令には `error`（`fatal`）。
- **試験用の拡張** `{"id":"9","cmd":"_feed_file","path":"/abs/a.wav","track":"mic","realtime":false}`：音声ファイルを本物の取得と同じ変換・分割に通して `audio` 事件を出し、`{"t":"ack","id":"9","chunks":36}` を返す。`mono_ns` は今の時刻から始まる。許可がない環境でコアの流れを試すのに使える。

### 会議 URL（6.1：`list_events`・`find_meeting_url`）

- **判定**は `Sources/Meeting.swift` の `matchMeetingURL` 1か所。文から `https://` で始まる URL を ASCII の URL 文字だけで切り出す（日本語の文にくっついていても切れる）。文末の `.,;:!?'"*` と、対になっていない `)` `]` は外す。左から順に見て、最初に規則に合ったものを返す（クエリはそのまま残す。Zoom の `pwd` が要るため）。
  - Meet：`meet.google.com/xxx-xxxx-xxx`（英字 3-4-3）。Zoom：`zoom.us` か `*.zoom.us` の `/j/…`・`/my/…`。Teams：`teams.microsoft.com/l/meetup-join/…`・`teams.live.com/meet/…`。Webex：`*.webex.com` でパスがあるもの。
  - 契約より絞った点：`http://` は対象外（契約の例はすべて https）、Webex は `www.webex.com` とパスのない URL を除く（宣伝のページを拾わないため）。ホストは大文字小文字を区別しない。
  - 他の URL の中に入っている URL（`https://example.com/?next=https://zoom.us/j/1`）は拾わない。
- **`list_events`**：`hours` は省略時 12、0 以下や 744 超は `fatal`。macOS 14 以降は `requestFullAccessToEvents`。許可が未決定なら要求し、答えを最大5分待つ（別の列で待つので、ほかの命令は止まらない）。拒否・制限・書き込みのみは `authorized:false, events:[]` に **`reason`**（`denied` / `restricted` / `write-only access` など）を足した `ack`。今から `hours` 時間先までに**重なる**予定（すでに始まっていてまだ終わっていない予定も含む）で、終日の予定を除き、開始時刻順。`url` は予定の URL → 場所 → メモの順に探した最初の会議 URL。`id` は `eventIdentifier`（繰り返しの予定では各回が同じ id になる）。日時は RFC 3339 の UTC（`2026-11-28T05:00:00Z`）。
- **`find_meeting_url`**：`browser` は `Google Chrome` / `Microsoft Edge` / `Arc` / `Safari`。それ以外は `fatal`。ブラウザが動いていなければ AppleScript を送らず（送ると起動してしまう）`url:null, title:null, reason:"not running"`。動いていれば `NSAppleScript`（メインスレッド）で、前面ウィンドウの表示中のタブ（Chromium 系は `active tab`、Safari は `current tab`）と、全ウィンドウのタブの URL・題名を一括で取る（Apple Event は数回）。前面のタブが会議 URL ならそれ、なければ最初に見つかったタブ。オートメーションの許可がない（-1743 / -1744）と `reason:"not authorized"`、その他の AppleScript の失敗は `reason:"applescript error <番号>: <文>"`。見つからなければ `url:null, title:null`（`reason` なし）。
- **試験用の拡張** `{"id":"m1","cmd":"_match_url","text":"…"}` → `{"t":"ack","id":"m1","url":"https://…" | null}`。許可なしで判定の規則を試せる。

## 許可（TCC）の扱い ― 契約との違い

**コアが実行ファイルを直接起動すると、TCC は親（コア）を「責任のあるプロセス」とみなす。** 親の Info.plist に使用目的の文字列がないと、音声認識の許可要求で**ヘルパーが abort する**（この Mac で確認。legacy の `transcribe` / `engine_health` で終了コード 134）。

そこでヘルパーは起動直後に、`responsibility_spawnattrs_setdisclaim`（非公開 API）を付けた `posix_spawn` で**自分自身を子として起動し直し**、親側は子の終了を待つだけの中継になる。stdin/stdout/stderr はそのまま子に引き継がれるので、コアからは見分けがつかない。これで許可はこの .app（`jp.myrec.helper` と、この Info.plist の文字列）に対して求められる。

- SIGTERM / SIGINT / SIGHUP は中継から子に転送する。中継が消えたら子も1秒以内に終わる。
- コア側で責任を持たせたい場合（コアの Info.plist に3つの文字列を入れる場合）は、環境変数 `MYREC_HELPER_NO_DISCLAIM=1` で起動し直しを止められる。
- アドホック署名では、ビルドし直すたびに許可がリセットされうる。配布時は Developer ID で署名する。

## 確かめたこと（この Mac、macOS 26.5.1、Apple シリコン）

- ビルド（universal）、署名、Info.plist。
- `ready` / `hello` / `list_inputs` / `list_browsers` / `engine_health` / `shutdown` / stdin が閉じたときの終了。
- analyzer での文字起こし（`spikes/speech/audio/s01〜s08.wav`）、8件同時（0.5秒）、`auto` → analyzer。x86_64 版を Rosetta で動かすと analyzer は使えず legacy に回ることも確認。
- エラー：ファイルがない・知らないエンジン・知らない命令 → `fatal`、壊れた JSON → `log` で続行。legacy は許可がなく `fatal "speech recognition not authorized"`。
- 変換：44.1kHz ステレオ float を `_feed_file` に通すと 3200 バイト×36 塊、`mono_ns` は 100ms 間隔で今の時刻と一致。変換後の音声を analyzer にかけ直しても同じ文が出る。
- 会議 URL の判定：`_match_url` で 39 件（4種それぞれの正例・負例、日本語の文に埋め込み、括弧・句読点つき、複数の URL で最初の会議 URL が選ばれ example.com などは飛ばされること）。
- `list_events`：許可が自動で拒否され、`authorized:false, events:[], reason:"denied"` の `ack` が返ること。`hours` の範囲外は `fatal`。
- `find_meeting_url`：動いていない Arc・Safari は AppleScript を送らずに `not running`（ブラウザは起動しない）。動いている Chrome・Edge は AppleScript が -1743 で拒否され `not authorized`（拒否まで数秒〜10秒かかる）。知らないブラウザは `fatal`。Info.plist の3つの文字列（`NSCalendarsFullAccessUsageDescription`・`NSCalendarsUsageDescription`・`NSAppleEventsUsageDescription`）。
- 取得：開始・停止・停止せずに再開始を繰り返しても落ちない。マイクは許可がなく `track_state failed "microphone not authorized"`、ブラウザはタップ作成まで成功して `running`、対象がなければ `failed "no process for …"`。

## 確かめられていないこと（この環境では許可が出ず、自動で拒否されるため）

- **マイクの音**（AVAudioEngine、エコー除去、機器の選択、抜き差し時の作り直し）。
- **ブラウザの音**：タップと集約機器は作れるが、IOProc が一度も呼ばれない（試作 AudioSpike も同じで 0 フレーム）。このため実際の音、`mono_ns` の実機での正しさ、対象が増減したときの作り直しは未確認。音が来ないときは3秒後に `log`（warn）を、デジタル無音が5秒続いたときも `log`（warn）を出す。
- **legacy の文字起こし**（SFSpeechRecognizer）の成功時の動き。
- **カレンダーの予定を実際に読むこと**（許可された場合の予定の取り出し、終日の除外、並び、予定の URL・場所・メモからの URL の取り出し、繰り返しの予定）。
- **ブラウザのタブを実際に読むこと**：許可された場合の AppleScript の結果の解釈（前面のタブの優先、題名）。Arc はこの Mac に入っていないため、Arc の AppleScript（`active tab`・`tabs of windows`）は一度も動かしていない。
- 許可ダイアログ（マイク・音声認識・カレンダー・オートメーション）が実際に出て、この .app の名前で許可されること。

画面のあるユーザーで `./test.sh` を実行し、許可を与えれば、SKIP の項目も試される。
