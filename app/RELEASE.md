# myrec を Developer ID で署名・公証して配る（Codex 向けの手順）

## 出すときの決まり（ローンチルール。2026-12-12 決定。下の手順より優先）

2026-12-11〜12 に続けて起きたこと：① 0.1.52・0.1.53 を `.env.local` なしでビルドして配り、その版は自動更新の行き先がなく、更新できないまま「ネットワークを確かめて」と出し続けた。② Drive 保存（#62、0.1.63）をマージ・配備したが、Google Cloud で Drive API を有効にしておらず、使った人が最初に失敗した。③ サーバーとブラウザ版は 0.1.63 なのに、Mac アプリは 0.1.61 のまま配っていなかった。同じことを起こさないため、次を守る。

**マージする前**

1. 外の設定が要る変更（Google Cloud の API・OAuth の範囲、Recall、Cloudflare のバインディング・シークレットなど）は、PR の本文に「本番で要る設定」を箇条書きにする。マージする前に本番で設定し、済んだことを PR に書く。済んでいなければマージしない。
2. 本番の設定は、画面の表示か API の応答で「有効」「入っている」を確かめてから済みと書く（「やったはず」で済みにしない）。

**出すとき**

3. Mac アプリは `app/scripts/release-publish.sh` だけで作って配る。手でのビルド・署名・`publish-update.sh` だけの配布はしない（行き先の入っていない版を配らないため）。
4. サーバー・ブラウザ版と Mac アプリは同じ版で出す。マージした PR に Mac アプリの変更があるのに Mac を配れないときは、その日のうちに配るか、配っていないことを利用者に伝える。
5. インストーラは毎回ドライブの「インストーラ_myrec」に置き直し、古い版はゴミ箱へ移す（下の手順 5）。

**出したあと（その日のうちに）**

6. `latest.json` の `version` が新しい版になっていること、1 つ前の版のアプリで「更新を確かめる」→「更新して再起動」が通ることを確かめる。
7. 新しい機能は本番で 1 回使ってみる（例：保存先のフォルダを選び、録音が 1 件ドライブに入る）。通らなければ、直すまで利用者に「まだ使えない」と伝える。
8. 自動更新の仕組み（更新確認・行き先・署名鍵）に触れた版は、前の版から実機で更新して確かめるまで配らない。

**自動更新が届かない版**（使っている人には、インストーラで入れ直してもらう）

- 0.1.0（自動更新なし）、0.1.52・0.1.53（行き先なしでビルド）

この作業は **署名用アカウント**で行う。Developer ID の証明書はこのアカウントのキーチェーンにある。アプリのビルドは ビルド用アカウントで済んでいる。

## 目的

- 開くときの「開発元を確認できません」「検証できませんでした」の確認を出さない（Developer ID で署名し、Apple の公証を通す）。
- マイクなどの許可を、版を上げても引き継ぐ（毎回同じチームの署名にする）。

## 手順

1. 証明書を確かめる。

   ```bash
   security find-identity -v -p codesigning | grep "Developer ID Application"
   security find-identity -v -p basic | grep "Developer ID Installer"
   ```

   - Application がない場合は、作業を止めてユーザーに知らせる。
   - Installer がない場合は、.pkg の代わりに dmg を作る（スクリプトが自動で切り替える）。

2. 公証の資格情報を確かめる。キーチェーンのプロファイル `myrec-notary` を使う。なければ一度だけ作る。Apple ID・チーム ID・App 用パスワードはユーザーに聞く。チャットやファイルには書かない。

   ```bash
   xcrun notarytool store-credentials myrec-notary --apple-id <Apple ID> --team-id <チーム ID> --password <App 用パスワード>
   ```

   別の名前のプロファイルがすでにあれば、`MYREC_NOTARY_PROFILE=<名前>` を付けて実行する。

3. 署名・公証して .pkg を作る。

   ```bash
   bash app/scripts/release-devid.sh
   ```

   スクリプトは次の順に行う。
   1. `app/target/release/bundle/macos/myrec.app` を一時フォルダに写す。
   2. 内側から署名する：`myrec-helper.app`（識別子 `jp.myrec.helper`）、次に本体。どちらも Hardened Runtime とタイムスタンプを付ける。エンタイトルメントは `app/scripts/entitlements-*.plist`。
   3. .pkg を作り、Developer ID Installer で署名する。インストール後に myrec を開くだけで、許可は消さない（`app/scripts/pkg-release/postinstall`）。
   4. `notarytool` で公証し、`stapler` で結果を貼り付ける。
   5. `spctl` で確かめる。

   成果物は `app/dist-mac/myrec-<版>.pkg`（または .dmg）。最後に SHA-256 が出る。

4. 確かめる。
   - `spctl` の結果が `accepted`、`source=Notarized Developer ID` になっていること。
   - 入れたアプリで `codesign -d -r- /Applications/myrec.app/Contents/Resources/myrec-helper.app` を実行し、designated requirement に `anchor apple generic` とチーム ID が入っていること。

5. 配る。
   - **インストーラーは必ず Google ドライブの「インストーラ_myrec」フォルダに置く**（https://drive.google.com/drive/folders/1gm86c_jiX_qHp3zjthNd7OxvZmf2A9NW）。インストーラーを作り直したら毎回置き直し、古いファイルはゴミ箱へ移す。置き場所はここ1つに決めている。
   - ドライブに置けない環境の場合は、成果物を `app/dist-mac/` に置き、ビルド用アカウント 側の Claude に「ドライブに置いて」と伝える（そちらにはドライブとの連携がある）。
   - GitHub のリリース v0.1.0 の添付を差し替える場合は、次を実行する。

     ```bash
     gh release upload v0.1.0 app/dist-mac/myrec-0.1.0.pkg --clobber -R LLNOZA/my-rec
     ```

## 注意

- 一時フォルダで署名するので、`app/target` のアプリはアドホック署名のまま残る（ビルド用アカウント 側で作り直せる）。
- 以前の版と同じバンドル ID（`jp.myrec.helper`、`jp.myrec.desktop`）で同じチームの署名なら、許可は引き継がれる。今夜配った、自作の証明書やアドホック署名の版で付けた許可は引き継がれないので、一度だけ許可し直す。
- アプリ自身も、新しい版を初めて開いたときにマイクが許可されていなければ、古い許可を消して求め直す（`fix_permissions_after_update`）。

## 自動更新で配る（2026-11-29 から。0.1.1 以降のアプリが受け取る）

1. （ビルド用アカウント）版の番号を上げてビルドする。上げる場所は CONTRACTS.md 16章。
2. （署名用アカウント）`bash app/scripts/release-devid.sh` を実行する。インストーラに加えて、`app/dist-mac/myrec-<版>.app.tar.gz`（署名・公証済みのアプリを固めたもの）ができる。
3. （ビルド用アカウント）更新用の署名を付けて、Cloudflare から配る。

   ```bash
   cd app/ui && npm run build:web
   ```

   ```bash
   MYREC_NOTES="変更点を 1〜2 行で" bash app/scripts/publish-update.sh --deploy
   ```

   - スクリプトは、アプリが「公証済みの Developer ID」であることを確かめてから署名する。違えば止まる。
   - `server/updates/` に `latest.json` と入れ物を置き、Worker をデプロイする（デプロイのときに `public/updates/` へ写される）。ブラウザ版の画面も一緒に出るので、先に `build:web` をする。
4. 確かめる：`curl -s "$MYREC_SERVER_URL/updates/latest.json"`（URL は `.env.local`） の `version` が新しい版になっている。前の版のアプリで、設定「アップデート」→「更新を確かめる」→「更新して再起動」。

0.1.0 のアプリには自動更新が入っていないので、0.1.1 だけは、これまでどおりインストーラで入れる。


## 鍵の控え（2026-11-29 追加。必ず人が行う）

自動更新の署名鍵をなくすと、配ったアプリに二度と更新を届けられない（Tauri の仕様。作り直した鍵で署名した版は、今のアプリが受け取らない）。今は ビルド用アカウント の `~/.myrec/updater.key` にしかない。Developer ID の証明書（署名用アカウント のキーチェーン）も同じく 1 か所にしかない。次の 3 か所に控える。鍵の中身はチャット・リポジトリ・Codex の指示書に書かない。

1. **パスワード管理アプリ**（1Password など）：`updater.key` の中身と、`app/src-tauri/tauri.conf.json` の `plugins.updater.pubkey` を、1 つの項目に「myrec 自動更新の署名鍵」として保存する。
2. **オフラインの控え**：暗号化した USB メモリなどに `updater.key` をコピーし、Mac とは別の場所に置く。
3. **Developer ID の証明書**：署名用アカウント のキーチェーンアクセスで「Developer ID Application: …」を秘密鍵ごと書き出し（.p12、パスワード付き）、1 と 2 の両方に保存する。

控えたら、控えた日付と場所（「1Password の○○保管庫」など、中身ではなく場所だけ）をこの節の下に書き足す。
