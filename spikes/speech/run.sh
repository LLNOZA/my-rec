#!/bin/bash
# usage: run.sh <mode> <name> <wav...>
cd "$(dirname "$0")"
mode=$1; name=$2; shift 2
files=(); for f in "$@"; do files+=("$PWD/$f"); done
rm -f results/$name.json results/$name.log
open -W -n --stdout $PWD/results/$name.log --stderr $PWD/results/$name.log build/SpeechSpike.app --args "$mode" "$PWD/results/$name.json" "${files[@]}" &
P=$!
for i in $(seq 1 150); do kill -0 $P 2>/dev/null || break; sleep 2; done
kill -0 $P 2>/dev/null && { echo "TIMEOUT"; pkill -f SpeechSpike; }
cat results/$name.log
