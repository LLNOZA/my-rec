#!/bin/bash
# myrec-helper のプロトコル試験。各項目に PASS / FAIL / SKIP を表示する。
# SKIP は、この環境で許可（TCC）がないため確かめられない項目。
cd "$(dirname "$0")"
APP=build/myrec-helper.app
[ -x "$APP/Contents/MacOS/myrec-helper" ] || ./build.sh || exit 1
exec /usr/bin/python3 -I - "$APP" "$(cd ../.. && pwd)/spikes/speech" <<'PY'
import sys, os, json, subprocess, threading, queue, time, base64, difflib, tempfile, wave, plistlib

APP, SPEECH = sys.argv[1], sys.argv[2]
EXE = os.path.join(APP, "Contents/MacOS/myrec-helper")
AUDIO = os.path.join(SPEECH, "audio")
REF = dict(l.rstrip("\n").split("\t")[0::2] for l in open(os.path.join(SPEECH, "sentences.tsv"), encoding="utf-8") if l.strip())
results = []

def check(name, ok, detail=""):
    tag = "PASS" if ok is True else ("SKIP" if ok is None else "FAIL")
    results.append(tag)
    print(f"[{tag}] {name}" + (f" — {detail}" if detail else ""), flush=True)

def sim(a, b):
    strip = lambda s: "".join(ch for ch in s if ch not in "、。，．,.!?！？ 　")
    return difflib.SequenceMatcher(None, strip(a), strip(b)).ratio()

class Helper:
    def __init__(self):
        self.p = subprocess.Popen([EXE], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.q = queue.Queue(); self.bad = []; self.events = []; self.replies = {}
        threading.Thread(target=self._read, daemon=True).start()
        self.err = []
        threading.Thread(target=lambda: [self.err.append(l.decode(errors="replace")) for l in self.p.stderr], daemon=True).start()
    def _read(self):
        for raw in self.p.stdout:
            try:
                o = json.loads(raw)
                assert isinstance(o, dict) and "t" in o
            except Exception:
                self.bad.append(raw[:200]); continue
            self.events.append(o)
            if o["t"] in ("ack", "error") and "id" in o: self.replies[o["id"]] = o
            self.q.put(o)
        self.q.put(None)
    def send(self, obj):
        self.p.stdin.write((obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False)).encode() + b"\n"); self.p.stdin.flush()
    def wait(self, pred, timeout=10):
        end = time.time() + timeout
        while time.time() < end:
            try: o = self.q.get(timeout=max(0.01, end - time.time()))
            except queue.Empty: break
            if o is None: return None
            if pred(o): return o
        return None
    def reply(self, id_, timeout=10):
        end = time.time() + timeout
        while time.time() < end:
            if id_ in self.replies: return self.replies[id_]
            if self.p.poll() is not None: time.sleep(0.2); return self.replies.get(id_)
            time.sleep(0.02)
        return None
    def cmd(self, id_, cmd, timeout=10, **kw):
        self.send(dict(id=id_, cmd=cmd, **kw)); return self.reply(id_, timeout)

# ---- 0. ビルド成果物 ----
info = subprocess.run(["lipo", "-archs", EXE], capture_output=True, text=True).stdout.split()
check("universal binary (arm64 + x86_64)", set(info) >= {"arm64", "x86_64"}, " ".join(info))
pl = plistlib.load(open(os.path.join(APP, "Contents/Info.plist"), "rb"))
keys = ["NSMicrophoneUsageDescription", "NSAudioCaptureUsageDescription", "NSSpeechRecognitionUsageDescription",
        "NSCalendarsFullAccessUsageDescription", "NSCalendarsUsageDescription", "NSAppleEventsUsageDescription"]
check("Info.plist (bundle id, LSUIElement, usage strings)", pl.get("CFBundleIdentifier") == "jp.myrec.helper" and pl.get("LSUIElement") is True and all(pl.get(k) for k in keys))
cs = subprocess.run(["codesign", "-v", APP], capture_output=True, text=True)
check("code signature valid", cs.returncode == 0, cs.stderr.strip())

h = Helper()
# ---- 1. 起動・hello ----
r = h.wait(lambda o: True, 5)
check("ready event first", r is not None and r["t"] == "ready" and {"os_version", "arch", "analyzer_available", "legacy_available"} <= r.keys(), json.dumps(r, ensure_ascii=False))
macos26 = bool(r and int(r["os_version"].split(".")[0]) >= 26)
a = h.cmd("1", "hello")
check("hello → ack with ready fields", a is not None and a["t"] == "ack" and "os_version" in a)

# ---- 2. 一覧 ----
a = h.cmd("2", "list_inputs")
ok = a is not None and a["t"] == "ack" and isinstance(a.get("inputs"), list) and all({"uid", "name", "default"} <= i.keys() for i in a["inputs"]) and sum(1 for i in a["inputs"] if i["default"]) <= 1
check("list_inputs", ok, ", ".join(f'{i["name"]}{"*" if i["default"] else ""}' for i in (a or {}).get("inputs", [])))
a = h.cmd("3", "list_browsers")
bs = (a or {}).get("browsers", [])
names = [b["name"] for b in bs]
ok = a is not None and names == ["Google Chrome", "Microsoft Edge", "Arc", "Safari"] and all(isinstance(b["running"], bool) and b["bundle_prefixes"] for b in bs) and "note" in bs[3]
check("list_browsers", ok, ", ".join(f'{b["name"]}={"running" if b["running"] else "-"}' for b in bs))

# ---- 3. エンジンの状態 ----
a = h.cmd("7", "engine_health", locale="ja-JP", timeout=30)
ok = a is not None and a["t"] == "ack" and isinstance(a.get("analyzer", {}).get("ok"), bool) and isinstance(a.get("legacy", {}).get("ok"), bool)
check("engine_health", ok, json.dumps(a and {k: a[k] for k in ("analyzer", "legacy")}, ensure_ascii=False))

# ---- 4. 文字起こし ----
s01 = os.path.join(AUDIO, "s01.wav")
if macos26:
    a = h.cmd("6", "transcribe", path=s01, locale="ja-JP", engine="analyzer", timeout=120)
    ok = a is not None and a["t"] == "ack" and a.get("engine") == "analyzer" and sim(a.get("text", ""), REF["s01"]) > 0.8
    check("transcribe analyzer s01", ok, a and f'{a.get("text") or a.get("message")} ({a.get("seconds")}s)')
    a = h.cmd("6b", "transcribe", path=s01, locale="ja-JP", engine="auto", timeout=60)
    check("transcribe auto → analyzer on macOS 26", a is not None and a.get("engine") == "analyzer", a and a.get("engine", a.get("message")))
    ids = [f"c{i:02d}" for i in range(1, 9)]
    t0 = time.time()
    for i, id_ in enumerate(ids, 1):
        h.send(dict(id=id_, cmd="transcribe", path=os.path.join(AUDIO, f"s{i:02d}.wav"), locale="ja-JP", engine="auto"))
    got = {id_: h.reply(id_, 120) for id_ in ids}
    sims = [sim((got[id_] or {}).get("text", ""), REF[f"s{i:02d}"]) for i, id_ in enumerate(ids, 1)]
    check("8 concurrent transcribe requests", all(g and g["t"] == "ack" for g in got.values()) and min(sims) > 0.6,
          f"{time.time()-t0:.1f}s wall, similarity min {min(sims):.2f} avg {sum(sims)/len(sims):.2f}")
else:
    check("transcribe analyzer", None, "macOS < 26")
a = h.cmd("6c", "transcribe", path=s01, locale="ja-JP", engine="legacy", timeout=60)
if a and a["t"] == "error" and a.get("kind") == "fatal" and "not authorized" in a.get("message", ""):
    check("transcribe legacy", None, "speech recognition permission denied in this session → fatal error returned correctly")
else:
    check("transcribe legacy", a is not None and a["t"] == "ack" and sim(a.get("text", ""), REF["s01"]) > 0.6, json.dumps(a, ensure_ascii=False))
a = h.cmd("6d", "transcribe", path="/nonexistent/x.wav", locale="ja-JP", engine="auto")
check("transcribe missing file → fatal", a is not None and a["t"] == "error" and a["kind"] == "fatal", a and a.get("message"))
a = h.cmd("6e", "transcribe", path=s01, locale="ja-JP", engine="bogus")
check("transcribe unknown engine → fatal", a is not None and a["t"] == "error" and a["kind"] == "fatal")

# ---- 5. 異常な入力 ----
a = h.cmd("u1", "nosuchcmd")
check("unknown command → error", a is not None and a["t"] == "error" and a["id"] == "u1")
h.send("{not json")
time.sleep(0.5)
lg = next((o for o in h.events if o["t"] == "log" and "invalid JSON" in o.get("message", "")), None)
a = h.cmd("1b", "hello")
check("invalid JSON → log event, helper keeps running", lg is not None and a is not None and a["t"] == "ack")

# ---- 6. 音声変換（試験用 _feed_file：44.1kHz ステレオ float → 16kHz モノ s16le） ----
tmp = tempfile.mkdtemp()
st44 = os.path.join(tmp, "st44.wav")
subprocess.run(["afconvert", "-f", "WAVE", "-d", "LEF32@44100", "-c", "2", s01, st44], check=True)
h.events.clear()
now = time.clock_gettime_ns(time.CLOCK_UPTIME_RAW)
a = h.cmd("f1", "_feed_file", path=st44, track="browser", timeout=20)
time.sleep(0.2)
chunks = [o for o in h.events if o["t"] == "audio" and o["track"] == "browser"]
pcm = [base64.b64decode(c["pcm"]) for c in chunks]
ns = [c["mono_ns"] for c in chunks]
d = [ns[i+1] - ns[i] for i in range(len(ns) - 1)]
ok = a is not None and len(chunks) == 36 and all(len(p) == 3200 for p in pcm) and d and min(d) == max(d) == 100_000_000 and abs(ns[0] - now) < 2e9
check("resample+chunk: 1600 samples/100ms, mono_ns spacing, CLOCK_UPTIME_RAW", ok, f"{len(chunks)} chunks, first mono_ns - now = {(ns[0]-now)/1e6:.1f} ms" if ns else "no chunks")
out16 = os.path.join(tmp, "conv16k.wav")
with wave.open(out16, "wb") as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(b"".join(pcm))
if macos26:
    a = h.cmd("f2", "transcribe", path=out16, locale="ja-JP", engine="analyzer", timeout=60)
    check("converted audio is intelligible (re-transcribed)", a is not None and a["t"] == "ack" and sim(a.get("text", ""), REF["s01"]) > 0.8, a and a.get("text"))

# ---- 7. 取得の開始・停止 ----
def capture_cycle(tag, prefixes):
    h.events.clear()
    a = h.cmd(f"s{tag}", "start_capture", timeout=30,
              mic={"enabled": True, "device_uid": None, "voice_processing": True},
              browser={"enabled": True, "bundle_prefixes": prefixes})
    ts = {o["track"]: o for o in h.events if o["t"] == "track_state"}
    return a, ts

a, ts = capture_cycle("1", ["com.google.Chrome", "com.microsoft.edgemac"])
check("start_capture → ack + track_state for both tracks", a is not None and a["t"] == "ack" and {"mic", "browser"} <= ts.keys(),
      "; ".join(f'{k}={v["state"]} ({v.get("detail","")})' for k, v in ts.items()))
mic, br = ts.get("mic", {}), ts.get("browser", {})
if mic.get("state") == "failed" and "not authorized" in mic.get("detail", ""):
    check("mic capture", None, "microphone permission denied in this session → track_state failed reported correctly")
time.sleep(4)
aud = {t: [o for o in h.events if o["t"] == "audio" and o["track"] == t] for t in ("mic", "browser")}
for t in ("mic", "browser"):
    if aud[t]:
        ok = all(len(base64.b64decode(o["pcm"])) == 3200 for o in aud[t])
        check(f"{t} audio events during capture", ok, f"{len(aud[t])} chunks in ~4s")
    else:
        check(f"{t} audio events during capture", None, "no audio delivered (permission / background session)")
a = h.cmd("t1", "stop_capture", timeout=10)
stopped = [o for o in h.events if o["t"] == "track_state" and o["state"] == "stopped"]
want = {k for k, v in ts.items() if v["state"] == "running"}
check("stop_capture → stopped for running tracks + ack", a is not None and a["t"] == "ack" and want <= {o["track"] for o in stopped}, f"stopped: {[o['track'] for o in stopped]}")

a, ts = capture_cycle("2", ["jp.myrec.no.such.browser"])
br = ts.get("browser", {})
check("browser with no matching process → failed, ack still returned", a is not None and a["t"] == "ack" and br.get("state") == "failed" and "no process" in br.get("detail", ""), br.get("detail"))
a = h.cmd("t2", "stop_capture")
a, ts = capture_cycle("3", ["com.apple.WebKit.GPU"])
time.sleep(2.5)
a2, ts2 = capture_cycle("4", ["com.google.Chrome"])   # 停止せずに再開始
a3 = h.cmd("t3", "stop_capture")
check("repeated start/stop (incl. restart without stop) survives", a and a2 and a3 and h.p.poll() is None)

# ---- 7b. 会議 URL の判定（試験用 _match_url。許可は不要） ----
MEET = "https://meet.google.com/abc-defg-hij"
cases = [
    # (文, 期待する url または None)
    (MEET, MEET),
    ("https://meet.google.com/abc-defg-hij?authuser=0", "https://meet.google.com/abc-defg-hij?authuser=0"),
    ("HTTPS://MEET.GOOGLE.COM/abc-defg-hij", "HTTPS://MEET.GOOGLE.COM/abc-defg-hij"),
    ("https://meet.google.com/", None),
    ("https://meet.google.com/landing", None),
    ("https://meet.google.com/abcd-efg-hij", None),
    ("http://meet.google.com/abc-defg-hij", None),
    ("https://meet.google.com.evil.example/abc-defg-hij", None),
    ("https://zoom.us/j/1234567890", "https://zoom.us/j/1234567890"),
    ("https://us02web.zoom.us/j/81234567890?pwd=AbCdEf123", "https://us02web.zoom.us/j/81234567890?pwd=AbCdEf123"),
    ("https://acme.zoom.us/j/81234567890", "https://acme.zoom.us/j/81234567890"),
    ("https://acme.zoom.us/my/tanaka", "https://acme.zoom.us/my/tanaka"),
    ("https://zoom.us/", None),
    ("https://zoom.us/pricing", None),
    ("https://zoom.us/j/", None),
    ("https://notzoom.us/j/123", None),
    ("https://zoom.us.example.com/j/123", None),
    ("https://teams.microsoft.com/l/meetup-join/19%3ameeting_NjQ%40thread.v2/0?context=%7b%22Tid%22%3a%22x%22%7d",
     "https://teams.microsoft.com/l/meetup-join/19%3ameeting_NjQ%40thread.v2/0?context=%7b%22Tid%22%3a%22x%22%7d"),
    ("https://teams.live.com/meet/9876543210?p=abc", "https://teams.live.com/meet/9876543210?p=abc"),
    ("https://teams.microsoft.com/l/channel/19%3aabc/General", None),
    ("https://teams.microsoft.com/", None),
    ("https://teams.live.com/", None),
    ("https://acme.webex.com/meet/tanaka", "https://acme.webex.com/meet/tanaka"),
    ("https://acme.webex.com/acme/j.php?MTID=m123", "https://acme.webex.com/acme/j.php?MTID=m123"),
    ("https://www.webex.com/", None),
    ("https://webex.com/meet/x", None),
    ("https://example.com", None),
    ("", None),
    ("会議の URL はありません", None),
    # 日本語の文に埋め込まれている
    ("参加はこちら：https://meet.google.com/abc-defg-hij です。", MEET),
    ("会議はhttps://meet.google.com/abc-defg-hijから（パスコード不要）", MEET),
    ("Zoom（https://us02web.zoom.us/j/81234567890?pwd=xyz）に参加", "https://us02web.zoom.us/j/81234567890?pwd=xyz"),
    ("「https://teams.live.com/meet/123」をクリック", "https://teams.live.com/meet/123"),
    ("詳細は (https://acme.webex.com/meet/tanaka). よろしく", "https://acme.webex.com/meet/tanaka"),
    ("<https://zoom.us/j/555>", "https://zoom.us/j/555"),
    # 複数の URL：会議でないものは飛ばし、最初の会議 URL
    ("資料 https://example.com/doc\n議事録 https://docs.google.com/document/d/1\nZoom https://zoom.us/j/111\nMeet https://meet.google.com/abc-defg-hij",
     "https://zoom.us/j/111"),
    ("https://meet.google.com/xyz-abcd-efg と https://zoom.us/j/222", "https://meet.google.com/xyz-abcd-efg"),
    ("https://example.com/?next=https://zoom.us/j/333 のみ", None),
    ("https://example.com https://www.webex.com/ https://zoom.us/pricing", None),
]
bad = []
for i, (text, want) in enumerate(cases):
    a = h.cmd(f"m{i}", "_match_url", text=text)
    if a is None or a["t"] != "ack" or "url" not in a or a["url"] != want:
        bad.append(f"{text[:60]!r}: got {a and a.get('url')!r}, want {want!r}")
check(f"_match_url: {len(cases)} cases (Meet/Zoom/Teams/Webex, Japanese text, multiple URLs)", not bad, "; ".join(bad[:5]))

# ---- 7c. カレンダー（list_events） ----
a = h.cmd("e1", "list_events", hours=12, timeout=330)
ok = a is not None and a["t"] == "ack" and isinstance(a.get("authorized"), bool) and isinstance(a.get("events"), list)
check("list_events → well-formed ack", ok, json.dumps(a, ensure_ascii=False)[:200])
if ok and a["authorized"]:
    import re
    iso = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
    evs = a["events"]
    good = all({"id", "title", "start", "end", "url", "calendar"} <= e.keys() and iso.match(e["start"]) and iso.match(e["end"]) for e in evs)
    check("list_events events (fields, RFC 3339 UTC, sorted)", good and [e["start"] for e in evs] == sorted(e["start"] for e in evs),
          f"{len(evs)} events, {sum(1 for e in evs if e['url'])} with meeting URL")
else:
    check("list_events with calendar access", None, f"calendar permission not granted in this session (reason: {(a or {}).get('reason')}) → authorized:false, events:[] returned correctly"
          if ok and a["events"] == [] else "malformed")
a = h.cmd("e2", "list_events", hours=0)
check("list_events hours=0 → fatal", a is not None and a["t"] == "error" and a["kind"] == "fatal")

# ---- 7d. ブラウザのタブ（find_meeting_url） ----
for i, name in enumerate(["Google Chrome", "Microsoft Edge", "Arc", "Safari"]):
    t0 = time.time()
    a = h.cmd(f"b{i}", "find_meeting_url", browser=name, timeout=90)
    ok = a is not None and a["t"] == "ack" and "url" in a and "title" in a
    reason = (a or {}).get("reason")
    detail = f'url={a.get("url")!r} title={a.get("title")!r} reason={reason!r} ({time.time()-t0:.1f}s)' if a else "no reply"
    if ok and a["url"] is None and reason in ("not running", "not authorized"):
        check(f"find_meeting_url {name}", None, f"{reason} → url:null ack returned correctly ({time.time()-t0:.1f}s)")
    elif ok and a["url"] is not None:
        check(f"find_meeting_url {name}", isinstance(a["url"], str) and a["url"].startswith("https://"), detail)
    else:
        # 動いていて許可もあり、会議のタブがない場合（reason なし）も正しい
        check(f"find_meeting_url {name}", ok and a["url"] is None and a["title"] is None and reason is None, detail)
a = h.cmd("b9", "find_meeting_url", browser="Firefox")
check("find_meeting_url unsupported browser → fatal", a is not None and a["t"] == "error" and a["kind"] == "fatal")

# ---- 8. 終了 ----
a = h.cmd("8", "shutdown")
try: code = h.p.wait(5)
except subprocess.TimeoutExpired: code = None
check("shutdown → ack and exit 0", a is not None and a["t"] == "ack" and code == 0, f"exit {code}")
check("stdout contained only JSON lines", not h.bad, f"{len(h.events)} events" + (f", bad: {h.bad[:3]}" if h.bad else ""))

h2 = Helper(); h2.wait(lambda o: o["t"] == "ready", 5); h2.p.stdin.close()
try: code = h2.p.wait(10)
except subprocess.TimeoutExpired: code = None
check("stdin EOF → exits", code == 0, f"exit {code}")

p, f, s = results.count("PASS"), results.count("FAIL"), results.count("SKIP")
print(f"\n{p} passed, {f} failed, {s} skipped (permission-blocked)")
sys.exit(1 if f else 0)
PY
