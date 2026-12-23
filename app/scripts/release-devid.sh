#!/bin/bash
# Developer ID で署名・公証した .pkg を作る。証明書のあるアカウント（署名用アカウント）で実行する。
# 使い方: bash app/scripts/release-devid.sh
#   公証の資格情報は、キーチェーンのプロファイル（既定 myrec-notary）を使う。なければ一度だけ:
#   xcrun notarytool store-credentials myrec-notary --apple-id <Apple ID> --team-id <チーム ID> --password <App 用パスワード>
set -euo pipefail
cd "$(dirname "$0")/.."
SRC="${MYREC_APP:-target/release/bundle/macos/myrec.app}"
PROFILE="${MYREC_NOTARY_PROFILE:-myrec-notary}"
[ -d "$SRC" ] || { echo "アプリがありません: ${SRC}（先に ビルド用アカウント 側で npx tauri build）"; exit 1; }
APPID=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)
INSTID=$(security find-identity -v -p basic | sed -n 's/.*"\(Developer ID Installer: [^"]*\)".*/\1/p' | head -1)
[ -n "$APPID" ] || { echo "Developer ID Application の証明書が見つかりません"; exit 1; }
echo "署名: $APPID"; [ -n "$INSTID" ] && echo "インストーラー: $INSTID" || echo "Developer ID Installer なし → dmg を作ります"
VER=$(/usr/libexec/PlistBuddy -c "Print CFBundleShortVersionString" "$SRC/Contents/Info.plist")
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
cp -R "$SRC" "$WORK/"; A="$WORK/myrec.app"; xattr -cr "$A"

# 1) 署名（内側から）：Hardened Runtime ＋ タイムスタンプ
codesign --force --timestamp --options runtime --entitlements scripts/entitlements-helper.plist --identifier jp.myrec.helper -s "$APPID" "$A/Contents/Resources/myrec-helper.app"
codesign --force --timestamp --options runtime --entitlements scripts/entitlements-app.plist -s "$APPID" "$A"
codesign --verify --deep --strict --verbose=2 "$A"

# 2) 入れ物（.pkg、Installer 証明書がなければ dmg）
# 出力先：dist-mac に書けなければ（別アカウントが作ったフォルダのとき）デスクトップへ
OUTDIR=dist-mac
mkdir -p "$OUTDIR" 2>/dev/null || true
[ -w "$OUTDIR" ] || { OUTDIR="$HOME/Desktop/myrec-release"; mkdir -p "$OUTDIR"; echo "dist-mac に書けないので $OUTDIR に出します"; }
if [ -n "$INSTID" ]; then
  mkdir -p "$WORK/root/Applications"; cp -R "$A" "$WORK/root/Applications/"
  pkgbuild --root "$WORK/root" --identifier jp.myrec.pkg --version "$VER" --install-location / --scripts scripts/pkg-release --compression latest --min-os-version 14.2 "$WORK/unsigned.pkg"
  OUT="$OUTDIR/myrec-$VER.pkg"
  productsign --sign "$INSTID" --timestamp "$WORK/unsigned.pkg" "$OUT"
else
  mkdir "$WORK/dmg"; cp -R "$A" "$WORK/dmg/"; ln -s /Applications "$WORK/dmg/Applications"
  OUT="$OUTDIR/myrec-$VER.dmg"
  hdiutil create -volname myrec -srcfolder "$WORK/dmg" -ov -format ULMO "$OUT"
  codesign --force --timestamp -s "$APPID" "$OUT"
fi

# 3) 公証 → 結果を貼り付け（オフラインでも確認が通るように）
xcrun notarytool submit "$OUT" --keychain-profile "$PROFILE" --wait
xcrun stapler staple "$OUT"

# 3.5) 自動更新用の入れ物（.app.tar.gz）。公証の結果をアプリにも貼ってから固める。
#      このアカウントで release-publish.sh に引き継ぐ
xcrun stapler staple "$A" || echo "アプリへの貼り付けはできませんでした（オンラインなら確認は通ります）"
COPYFILE_DISABLE=1 tar -czf "$OUTDIR/myrec-$VER.app.tar.gz" -C "$WORK" myrec.app
echo "更新用: $OUTDIR/myrec-$VER.app.tar.gz"

# Installer 証明書があれば、公証済みアプリから DMG も作る。
if [[ "$OUT" == *.pkg ]]; then
  mkdir "$WORK/dmg"; cp -R "$A" "$WORK/dmg/"; ln -s /Applications "$WORK/dmg/Applications"
  DMG="$OUTDIR/myrec-$VER.dmg"
  hdiutil create -volname myrec -srcfolder "$WORK/dmg" -ov -format ULMO "$DMG"
  codesign --force --timestamp -s "$APPID" "$DMG"
  xcrun notarytool submit "$DMG" --keychain-profile "$PROFILE" --wait
  xcrun stapler staple "$DMG"
  spctl -a -vvv -t open --context context:primary-signature "$DMG"
  shasum -a 256 "$DMG"
fi

# 4) 確認
if [[ "$OUT" == *.pkg ]]; then spctl -a -vvv -t install "$OUT"; else spctl -a -vvv -t open --context context:primary-signature "$OUT"; fi
shasum -a 256 "$OUT"
echo "できました: $OUT"
