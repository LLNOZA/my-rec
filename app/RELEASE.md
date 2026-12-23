# myrec を Developer ID で署名・公証して配る（Codex 向けの手順）

Developer ID のある Mac のアカウントから、ビルド・公証・更新署名・公開・配信確認まで続けて行う。別ユーザーのログインや配布票の監視には依存しない。

## 目的

- 開くときの「開発元を確認できません」「検証できませんでした」の確認を出さない（Developer ID で署名し、Apple の公証を通す）。
- マイクなどの許可を、版を上げても引き継ぐ（毎回同じチームの署名にする）。

## 通常の配布

クリーンな main から Mac 版をビルドした後、下のコマンドで署名・公証・公開・検証を続けて実行できる。初回の準備は下記を参照。更新の鍵が未設定なら署名前に止まる。

```bash
MYREC_NOTES="更新内容" MYREC_GH_NOTES="Release notes" bash app/scripts/release-mac.sh
```

## 署名と公証の手順

1. 証明書を確かめる。

   ```bash
   security find-identity -v -p codesigning | grep "Developer ID Application"
   security find-identity -v -p basic | grep "Developer ID Installer"
   ```

   - Application がない場合は、作業を止めてユーザーに知らせる。
   - Installer がない場合は、.pkg の代わりに dmg を作る（スクリプトが自動で切り替える）。

2. 公証の資格情報を確かめる。キーチェーンのプロファイル `myrec-notary` を使う。なければ一度だけ作る。Apple ID・チーム ID・App 用パスワードは本人が手元で入力し、チャットやファイルには書かない。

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

   Installer 証明書がある場合は PKG と DMG の両方、なければ DMG だけを作る。通常の公開では公証済みの両方と更新用の app.tar.gz が必要。

4. 確かめる。
   - `spctl` の結果が `accepted`、`source=Notarized Developer ID` になっていること。
   - 入れたアプリで `codesign -d -r- /Applications/myrec.app/Contents/Resources/myrec-helper.app` を実行し、designated requirement に `anchor apple generic` とチーム ID が入っていること。

5. 下の「自動更新で配る」を実行する。Google ドライブにも配布する場合は指定フォルダに置き、再取得して手元の SHA-256 と照合する。旧版の削除は別の操作として扱う。

## 注意

- 一時フォルダで署名するので、`app/target` のアプリはアドホック署名のまま残る（ビルド用アカウント 側で作り直せる）。
- 以前の版と同じバンドル ID（`jp.myrec.helper`、`jp.myrec.desktop`）で同じチームの署名なら、許可は引き継がれる。今夜配った、自作の証明書やアドホック署名の版で付けた許可は引き継がれないので、一度だけ許可し直す。
- アプリ自身も、新しい版を初めて開いたときにマイクが許可されていなければ、古い許可を消して求め直す（`fix_permissions_after_update`）。

## 自動更新で配る

- 署名用アカウントの `~/.myrec/updater.key` に、配布済みアプリの公開鍵と対になる元の鍵を一度だけ用意する（ディレクトリ 700、本人所有のファイル 600）。鍵の複製は所有者が承認した場合だけ行う。共有フォルダやリポジトリに置かない。新しい鍵を作ると既存のアプリに届かなくなる。
- `.env.local` の `MYREC_SERVER_URL` をビルド前に確認する。複数の Cloudflare アカウントがある場合は同じファイルに対象の `CLOUDFLARE_ACCOUNT_ID` を設定する。GitHub CLI、Wrangler、Node.js 24.13 以降を使用する。
- 版を上げた main のコミットでビルドし、公証済みの 3 ファイルを作る。すでに公証した場合はそのまま使う。署名だけの依頼では公開しない。
- 公開を依頼された場合は以下のコマンドをリポジトリ直下で実行する。引数は対象の版とビルドしたコミット。スクリプトは自動更新サーバーの既存の版を確認し、指定コミットのブラウザ版と Worker を一時ディレクトリに構築する。更新署名とアーカイブを検証してから配信し、実際のダウンロードと GitHub での最新版・タグ・DMG・PKG を照合する。

```bash
MYREC_NOTES="更新内容" MYREC_GH_NOTES="Release notes" bash app/scripts/release-publish.sh "$VER" "$SHA"
# 読み取り確認だけを行う場合
bash app/scripts/release-publish.sh "$VER" "$SHA" --check
```

- 配信先の確認が失敗したときは未完了。再実行時はすでに同一版が配信されていれば再署名や Worker の再配備を省き、再検証する。古い版への巻き戻しは拒否する。配信中の Mac 更新を含めずに Worker だけを再配備しない。別の作業コピーを使う際は最新の署名済みアーカイブと latest.json を server/updates にそろえる。
- 端末への反映は別途確認する。開いたままの会議を無断で終了しない。

## 鍵の控え（2026-11-29 追加。必ず人が行う）

自動更新の署名鍵をなくすと、配ったアプリに二度と更新を届けられない（Tauri の仕様。作り直した鍵で署名した版は、今のアプリが受け取らない）。署名に使う鍵はアカウントごとの `~/.myrec/updater.key` に置く。Developer ID の証明書（署名用アカウント のキーチェーン）も同じく 1 か所にしかない。次の 3 か所に控える。鍵の中身はチャット・リポジトリ・Codex の指示書に書かない。

1. **パスワード管理アプリ**（1Password など）：`updater.key` の中身と、`app/src-tauri/tauri.conf.json` の `plugins.updater.pubkey` を、1 つの項目に「myrec 自動更新の署名鍵」として保存する。
2. **オフラインの控え**：暗号化した USB メモリなどに `updater.key` をコピーし、Mac とは別の場所に置く。
3. **Developer ID の証明書**：署名用アカウント のキーチェーンアクセスで「Developer ID Application: …」を秘密鍵ごと書き出し（.p12、パスワード付き）、1 と 2 の両方に保存する。

控えたら、控えた日付と場所（「1Password の○○保管庫」など、中身ではなく場所だけ）をこの節の下に書き足す。
