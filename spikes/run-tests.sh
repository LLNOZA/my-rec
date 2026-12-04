#!/bin/bash
# myrec 試作：許可が必要な試験をまとめて実行する（画面にログインしているアカウントで実行）
#
# 事前に：
#   ・スピーカーで音を出す（イヤホンを外す）。音量は普段の会議くらい
#   ・Google Chrome を起動しておく
# 途中で許可のダイアログ（音声認識・マイク・システムオーディオ録音）が出たら「許可」を押す。
# 所要時間：約3分。最後に結果フォルダの場所を表示する。

set -u
cd "$(dirname "$0")"
HERE="$PWD"
OUT="$HERE/results/$(scutil --get LocalHostName 2>/dev/null || hostname -s)-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"; chmod 777 "$OUT"
{ echo "macOS $(sw_vers -productVersion) $(uname -m)"; echo "user $(whoami)"; } > "$OUT/env.txt"

AUDIO=(); for i in 01 02 03 04 05 06 07 08 09 10; do AUDIO+=("$HERE/speech/audio/s$i.wav"); done
LONG="$HERE/speech/audio/long.wav"

wait_app() {  # $1=PID $2=上限秒
  for _ in $(seq 1 "$2"); do kill -0 "$1" 2>/dev/null || return 0; sleep 1; done
  echo "  時間切れのため停止します"; kill "$1" 2>/dev/null
}

echo "== 1/3 従来の音声認識（SFSpeechRecognizer・端末内）=="
echo "   「音声認識」の許可を求められたら「許可」を押してください。"
open -n -W --stdout "$OUT/legacy.log" --stderr "$OUT/legacy.log" \
  "$HERE/speech/build/SpeechSpike.app" --args legacy "$OUT/legacy.json" "${AUDIO[@]}" &
wait_app $! 180
open -n -W --stdout "$OUT/legacy-concurrent.log" --stderr "$OUT/legacy-concurrent.log" \
  "$HERE/speech/build/SpeechSpike.app" --args legacy-concurrent "$OUT/legacy-concurrent.json" "$LONG" "$LONG" &
wait_app $! 180

audio_run() {  # $1=vp(0/1)
  local vp=$1 dir="$OUT/audio-vp$1"
  mkdir -p "$dir"; chmod 777 "$dir"
  echo "   録音を始めます（75秒）。"
  open -n -W --stdout "$dir/log.txt" --stderr "$dir/log.txt" \
    "$HERE/audio/build/AudioSpike.app" --args 75 "$vp" "$dir" com.google.Chrome &
  local pid=$!
  sleep 4
  open -a "Google Chrome" "$LONG"                       # ブラウザから会議の音声を流す
  sleep 22
  say -v Kyoko "これは別のアプリの音です。ブラウザの音声には入らないはずです。"   # ブラウザ以外の音
  sleep 10
  echo ""
  echo "   >>> 今、マイクに向かって次の文を読んでください："
  echo "   >>> 「マイクのテストです。今日の天気は晴れです。」"
  echo ""
  wait_app $pid 100
}

echo "== 2/3 ブラウザ音声＋マイク（エコー除去あり）=="
echo "   「マイク」「システムオーディオ録音」の許可を求められたら「許可」を押してください。"
echo "   許可した直後は録れていないことがあります。その場合はもう一度このスクリプトを実行してください。"
audio_run 1

echo "== 3/3 ブラウザ音声＋マイク（エコー除去なし・比較用）=="
audio_run 0

chmod -R a+rwX "$OUT"
echo ""
echo "完了しました。結果：$OUT"
echo "Chrome に開いた long.wav のタブは閉じてかまいません。"
