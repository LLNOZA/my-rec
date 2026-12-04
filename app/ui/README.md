# myrec 画面（app/ui）

React 18 + TypeScript + Vite。Tauri 2 アプリの画面です。コアとのつなぎ方は [CONTRACTS.md](../CONTRACTS.md) の 3章と 6.2・6.4。

## 動かす

```sh
npm install
npm run dev      # http://localhost:5173 （Tauri の devUrl）
npm run build    # 型検査 + dist/ に出力（Tauri の frontendDist = ../ui/dist）
```

## ダミー（モック）で動かす

ブラウザで直接開く（`window.__TAURI_INTERNALS__` がない）と、`src/mock.ts` のダミーのコアで動きます。

- 進行中の会議「週次定例」が1つあり、数秒ごとに発言が届きます（話し中・音量・送信待ちも再現）。
- 「録音ボットを呼ぶ」で 準備中 → 入室待ち → 入室済み → 録音中 と進みます。Meet / Zoom / Teams 以外の URL だと「入室できませんでした」になります。
- 過去の会議（11/27 週次定例など）は録音つきで、時計だけで再生を真似ます（音は出ません）。
- カレンダー連携はダミーでは最初から ON。「今日の予定」に、1〜2分後に始まる「デザインレビュー」（Meet の URL あり）、2時間半後の「1on1（佐藤さん）」（URL なし）、4時間半後の Zoom の予定が出ます。知らせのカード「まもなく会議が始まります」（`upcoming`）も出ます。
- 予定の「文字起こしを開始」「ボットを呼ぶ」や、`upcoming` の知らせのボタンを押すと、会議を作って開始し、コアと同じく `navigate` 事件で会議の画面に移ります。
- 「ブラウザから取得」は Meet の URL（と会議名「デザインレビュー」）を返します。
- ショートカットの真似：（mock では）⌘⇧B（Ctrl⇧B）で `navigate {route:"#/", focus:"bot"}` が届き、ホームの会議URL欄にフォーカスします。⌘⇧R は進行中の文字起こしを止める／なければ新しい会議で開始します。
- 設定の「今月の利用量」は「録音ボット 12分 / 上限 600分」、「接続を確認」は成功、「Finder で開く」は `~/Library/Application Support/jp.myrec.desktop` を返します。

URL のパラメーター（ダミーのときだけ）:

| パラメーター | 意味 |
| --- | --- |
| `?notices=all` | 状態とエラーのカードを全種類出す |
| `?notices=none` | カードを出さない |
| `?live=off` | 進行中の会議のシミュレーションを止める |
| `?seek=1086` | 会議の詳細を、録音の 1086 秒の位置で開く |
| `?calendar=off` | カレンダー連携を OFF で始める（ホームは設定への案内1行だけ） |
| `?find=none` / `notrunning` / `denied` | 「ブラウザから取得」を失敗させる（見つからない／起動していない／オートメーション未許可） |
| `?usage=nolimit` / `high` | 利用量を「上限なし」／ 571分にする |

例：`http://localhost:5173/?notices=none&seek=1086#/meeting/m-1127`

## 構成

```
src/
  api.ts            invoke / listen の包み。Tauri の外ではダミーに切り替え
  mock.ts           ダミーのコア（サンプルデータとシミュレーション）
  types.ts          CONTRACTS 3.1 の型
  format.ts         時刻・ラベルの表示
  router.ts         ハッシュでの画面切り替え（#/ 、#/meeting/:id 、#/settings）
  App.tsx           左のメニュー、知らせのカード、画面の切り替え、navigate 事件（ハッシュを変え、focus なら会議URL欄へ）
  screens/          Home（ホーム）・Live（会議中）・Detail（会議の詳細）・Settings（設定）
                    MeetingScreen は会議が active なら Live、それ以外は Detail を出す
  components/       NoticeStack・ConfirmDialog・Toast・Sparkle・TodayEvents（ホームの「今日の予定」）
  styles.css        Mono Mint のトークン（ライト／ダーク）と全スタイル
screenshots/        各画面のスクリーンショット（ダミーで撮影）
```

スクリーンショット：`1-home.png` はカレンダー OFF（`?notices=none&calendar=off`）、`1-home-calendar.png` は ON で `upcoming` の知らせつき、`1-home-dark` / `1-home-narrow`（390px）は ON。`5-settings*` はページ全体です。

## Tauri 側へのお願い

- フォントは Google Fonts から読みます。CSP で `style-src https://fonts.googleapis.com` と `font-src https://fonts.gstatic.com` を許可してください（許可しない場合はヒラギノ等で表示されます）。
- 録音の再生は `convertFileSrc` を使うので、asset プロトコル（`assetProtocol.enable` と scope、CSP の `media-src asset: http://asset.localhost`）が必要です。
- `find_meeting_url` の `reason` の値は CONTRACTS に決まりがないので、画面は緩く判定しています：`running` を含めば「〇〇が起動していません」（〇〇は設定のブラウザ）、`auth` / `permi` / `denied` / `-1743` を含めば「オートメーションで許可」、それ以外は「会議のタブが見つかりませんでした」。`not_running` / `not_authorized` / `not_found` を使ってもらえると確実です。
- `navigate` の `route` は `#/…` を想定（`/…` でも受けます）。`focus` が `bot` / `url` なら、ホームの会議URL欄にフォーカスしてスクロールします（ボットを自動では呼びません）。
- `upcoming` の知らせのボタンは画面側では `notice_action` を呼ぶだけで、移動はコアの `navigate` に任せます。
- 設定の「接続を確認」（`test_server`）は、入力中の端末トークンがあれば先に `set_server_token` してから呼びます。サーバーの URL は保存済みのものが使われる前提です（未保存の URL を確かめるには先に「変更を保存」）。
- 保存先のパスは「Finder で開く」（`open_data_dir`）の戻り値で置き換えます。押す前は `~/Library/Application Support/jp.myrec.desktop` と表示します。
- 知らせのボタンのうち `open_settings`（設定へ）・`open_meeting` / `fix_url`（その会議へ）は、`notice_action` を呼んだあと画面側でも移動します。
