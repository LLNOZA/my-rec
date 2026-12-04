#!/bin/bash
# run-tests.sh の結果を分析する（どのアカウントで実行してもよい）
# 使い方: ./analyze.sh results/<結果フォルダ>
set -u
cd "$(dirname "$0")"
HERE="$PWD"; R="$1"; [[ "$R" = /* ]] || R="$HERE/$R"
APP="$HERE/speech/build/SpeechSpike.app"

run_app() {  # mode out.json files...
  local mode=$1 out=$2; shift 2
  open -n -W --stdout "$out.log" --stderr "$out.log" "$APP" --args "$mode" "$out" "$@" &
  local p=$!; for _ in $(seq 1 240); do kill -0 $p 2>/dev/null || break; sleep 1; done
}

cat "$R/env.txt"
for f in legacy legacy-concurrent; do
  echo "== $f =="
  if [ -f "$R/$f.json" ]; then (cd speech && python3 cer.py "$R/$f.json"; python3 show.py "$R/$f.json" | head -2)
  else cat "$R/$f.log" 2>/dev/null; fi
done

for d in "$R"/audio-vp*; do
  echo "== $(basename "$d") =="
  python3 - "$d/report.json" <<'EOF'
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception as e: print('report なし',e); sys.exit()
print({k:d.get(k) for k in ['micAuthorized','tapStarted','tapError','micError','browserFrames','browserPeak','micFrames']})
print('対象プロセス', [(t['bundle'],t['pid']) for t in d.get('targets',[])], '途中で増えたプロセス', [(t['bundle'],t['pid']) for t in d.get('newBrowserProcessesDuringRun',[])])
EOF
  for k in browser mic; do
    [ -f "$d/$k.caf" ] || continue
    afconvert -f WAVE -d LEI16@16000 -c 1 "$d/$k.caf" "$d/$k-16k.wav" 2>/dev/null
  done
  files=(); for k in browser mic; do [ -f "$d/$k-16k.wav" ] && files+=("$d/$k-16k.wav"); done
  [ ${#files[@]} -gt 0 ] && run_app analyzer "$d/transcript.json" "${files[@]}"
  python3 - "$d/transcript.json" <<'EOF'
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception as e: print('文字起こしなし',e); sys.exit()
for r in d['results']:
    t=r.get('text',''); f=r['file']
    print(f'--- {f}\n{t}')
    chk={'ブラウザ外の音（say）が入った':'別のアプリ' in t,
         'Chrome の音声が入った':('進捗' in t or '見積もり' in t),
         '利用者の声が入った':('マイクのテスト' in t or '天気' in t)}
    print('  判定:', {k:v for k,v in chk.items()})
EOF
done
