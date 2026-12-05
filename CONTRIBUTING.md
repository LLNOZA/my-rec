# myrec への貢献 / Contributing to myrec

PR・issue を歓迎します。小さな直し（誤字・説明の追加・1 か所の不具合）でも大丈夫です。
PRs and issues are welcome — small ones (typos, docs, a single bug fix) included. English is fine.

## どこから始めるか / Where to start

- [`good first issue`](https://github.com/LLNOZA/my-rec/labels/good%20first%20issue) のラベルが付いた issue は、範囲が小さく、どのファイルを見ればよいか書いてあります。
- 大きな変更（新しい機能・データの形を変えるもの）は、先に issue で相談してください。
- Issues labeled `good first issue` are small and point to the files involved. For larger changes (new features, data format changes), please open an issue first.

## リポジトリの中身 / Layout

| 場所 / Path | 中身 / What |
| --- | --- |
| `app/ui` | 画面（React + Vite）。Mac アプリとブラウザ版で共通 / UI shared by the Mac app and the web version |
| `app/core` | Mac アプリの中心（Rust）：録音・文字起こし・保存・同期 / Rust core: capture, transcription, storage, sync |
| `app/src-tauri` | Mac アプリ（Tauri） / Tauri shell |
| `app/helper` | 音声の取り込みとカレンダー（Swift） / Swift helper for audio capture and calendars |
| `server` | サーバー（Cloudflare Worker と、手元で動く Node 版） / Server (Cloudflare Worker, plus a local Node runner) |
| `ios` | iPhone アプリ（SwiftUI） / iPhone app |
| `app/CONTRACTS.md` | 動きの約束ごと。動きを変えたら、ここも直す / Behavior spec — update it when behavior changes |

## 手元で動かす / Running locally

必要なもの / Requirements: Node.js 24.13 以上。Mac アプリは macOS 14.2 以上・Rust・Xcode。

### 画面だけ（いちばん手軽） / UI only (easiest)

模擬のデータで画面が動きます。サーバーも Mac アプリも要りません。
Runs the UI against mock data — no server or Mac app needed.

```bash
cd app/ui && npm install && npm run dev
```

http://localhost:5173 を開きます。

### サーバーとブラウザ版 / Server + web version

```bash
cd server && npm install
mkdir -p /tmp/myrec-local
DATABASE_PATH=/tmp/myrec-local/s.sqlite FILES_DIR=/tmp/myrec-local/files RECALL_MODE=mock LOGIN_PASSWORD=local-dev-pass PORT=8787 npm start
```

別のターミナルで / In another terminal:

```bash
cd app/ui && npm run dev -- --mode web --port 5174
```

http://localhost:5174 を開き、ユーザー `admin`・パスワード `local-dev-pass` で入ります（サーバーの URL は `http://localhost:8787`）。

### Mac アプリ / Mac app

リポジトリ直下の `.env.example` を `.env.local` に写し、サーバーの URL を入れます（空でも動きます。そのときはログイン画面で URL を入れます）。

```bash
cd app && npm install && npx tauri dev
```

### iPhone アプリ / iPhone app

[ios/README.md](./ios/README.md) を見てください。

## 試験 / Tests

PR を出す前に、変えた所の試験と型チェックを通してください。
Please run the checks for the parts you changed.

```bash
cd server && npm test && npm run typecheck
```

```bash
cd app/ui && npm run build
```

```bash
cd app && cargo test -p myrec-core
```

## PR の出し方 / Pull requests

- 1 つの PR に 1 つの変更。小さいほど早く見られます / One change per PR; small PRs get reviewed faster.
- 何を変えたか・なぜか・どう確かめたかを書いてください（テンプレートがあります）。
- 画面を変えたときは、前と後の画像があると助かります / Screenshots help for UI changes.
- 動きを変えたときは `app/CONTRACTS.md` も直してください。
- 個人の名前・メールアドレス・サーバーの URL・キーは、ファイルにもコミットにも入れないでください（サーバーの URL は `.env.local` に置きます）。
- Don't commit personal names, emails, server URLs or API keys (server URLs belong in `.env.local`).

## AI を使った PR / AI-assisted PRs

AI（Claude・Copilot・Codex など）を使って書いた PR も歓迎します。そのときは次のことをお願いします。
AI-assisted PRs are welcome. Please:

- AI を使ったことを PR に書く / Say in the PR that AI was used.
- 自分で動かして確かめたこと、確かめていないことを書く / List what you actually ran and checked, and what you didn't.
- 変更の中身を自分で説明できる状態で出す / Make sure you can explain the change yourself.

## ライセンス / License

出していただいた変更は、このリポジトリと同じ [AGPL-3.0-only](./LICENSE) で公開されます。
Contributions are licensed under [AGPL-3.0-only](./LICENSE), the same as this repository.
