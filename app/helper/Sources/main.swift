// myrec-helper：音声の取得と Mac 内蔵の音声認識を受け持つ子プロセス
// stdin に命令（JSON Lines）、stdout に事件（JSON Lines）、stderr にログ。CONTRACTS.md 2章を参照。
import Foundation
import AppKit
import AVFoundation
import Speech
import EventKit

reexecAsDisclaimedChildIfNeeded()
Out.setup()
// 画面を撮る（ScreenCaptureKit）には、ウィンドウサーバーとのつながりの初期化が要る（ないと CGS_REQUIRE_INIT で落ちる）。
// 画面に出ない（Dock にも出ない）アプリとして初期化する。メインスレッドで、ほかの処理より先に
let helperApp = NSApplication.shared
helperApp.setActivationPolicy(.prohibited)

// ---- 基本情報 ----
func osVersionString() -> String {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    return "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
}
#if arch(arm64)
let archName = "arm64"
#else
let archName = "x86_64"
#endif

func readyInfo() -> [String: Any] {
    ["os_version": osVersionString(), "arch": archName,
     "analyzer_available": SpeechEngines.analyzerAvailable,
     "legacy_available": SpeechEngines.legacyAvailable()]
}

// ---- ブラウザ一覧 ----
struct BrowserDef { let name: String; let prefixes: [String]; let appBundleIDs: [String]; let note: String? }
let browserDefs: [BrowserDef] = [
    BrowserDef(name: "Zoom", prefixes: ["us.zoom.xos"], appBundleIDs: ["us.zoom.xos"], note: nil),
    BrowserDef(name: "Microsoft Teams", prefixes: ["com.microsoft.teams2", "com.microsoft.teams"], appBundleIDs: ["com.microsoft.teams2", "com.microsoft.teams"], note: nil),
    BrowserDef(name: "Google Chrome", prefixes: ["com.google.Chrome"], appBundleIDs: ["com.google.Chrome"], note: nil),
    BrowserDef(name: "Microsoft Edge", prefixes: ["com.microsoft.edgemac"], appBundleIDs: ["com.microsoft.edgemac"], note: nil),
    BrowserDef(name: "Arc", prefixes: ["company.thebrowser.Browser"], appBundleIDs: ["company.thebrowser.Browser"], note: nil),
    BrowserDef(name: "Brave", prefixes: ["com.brave.Browser"], appBundleIDs: ["com.brave.Browser"], note: nil),
    BrowserDef(name: "Firefox", prefixes: ["org.mozilla.firefox"], appBundleIDs: ["org.mozilla.firefox"], note: nil),
    BrowserDef(name: "Safari", prefixes: ["com.apple.WebKit.GPU"], appBundleIDs: ["com.apple.Safari"],
               note: "shared: Safari の音は WebKit の共有プロセス（com.apple.WebKit.GPU）から出るため、WebKit を使う他のアプリの音も入る"),
]

func listBrowsers() -> [[String: Any]] {
    let procs = audioProcesses()
    let apps = NSWorkspace.shared.runningApplications.compactMap(\.bundleIdentifier)
    return browserDefs.map { b in
        let audio = procs.filter { p in b.prefixes.contains { p.bundleID.hasPrefix($0) } }
        // アプリ本体は ID の完全一致で見る（com.apple.Safari.SafeBrowsing.Service などの裏方を数えない）
        let appRunning = apps.contains { id in b.appBundleIDs.contains(id) }
        // Safari は共有プロセスが常にいるので、Safari 本体が動いているかで判断する
        let running = b.name == "Safari" ? appRunning : (appRunning || !audio.isEmpty)
        var o: [String: Any] = ["name": b.name, "bundle_prefixes": b.prefixes, "running": running, "audio_processes": audio.count]
        if let n = b.note { o["note"] = n }
        return o
    }
}

/// 「別のブラウザが鳴っている」の見張りで見比べるブラウザ。Safari の共有プロセスはほかのアプリの音も出すので、Safari 本体が動いているときだけ
func elsewhereCandidates() -> [BrowserTrack.Candidate] {
    let safari = NSWorkspace.shared.runningApplications.contains { $0.bundleIdentifier == "com.apple.Safari" }
    return browserDefs.filter { $0.name != "Safari" || safari }.map { BrowserTrack.Candidate(name: $0.name, prefixes: $0.prefixes) }
}

func listInputs() -> [[String: Any]] {
    let def = defaultInputDevice()
    return inputDevices().map { ["uid": $0.uid, "name": $0.name, "default": $0.id == def] }
}

// ---- 取得の管理 ----
let captureQueue = DispatchQueue(label: "jp.myrec.helper.capture")
let mic = MicTrack()
let browser = BrowserTrack()
let callWatch = CallWatch()

func startCapture(_ msg: [String: Any]) {
    // エコー除去がオンだとブラウザの音が届かない Mac がある（マイクの Voice Processing と、プロセスタップの集約機器がぶつかる）。
    // ブラウザに音が来なければ、エコー除去を切ってつなぎ直す
    browser.onNoBuffers = { mic.turnOffVoiceProcessing(reason: "browser_blocked") }
    browser.candidates = elsewhereCandidates
    let m = msg["mic"] as? [String: Any] ?? [:]
    let b = msg["browser"] as? [String: Any] ?? [:]
    // 前の取得が残っていれば止めてから始め直す
    mic.stop(); browser.stop()
    // 2系統は独立：片方の失敗はもう片方に影響させない
    let group = DispatchGroup()
    if m["enabled"] as? Bool ?? false {
        DispatchQueue.global().async(group: group) {
            mic.start(deviceUID: m["device_uid"] as? String, voiceProcessing: m["voice_processing"] as? Bool ?? true)
        }
    }
    if b["enabled"] as? Bool ?? false {
        let prefixes = (b["bundle_prefixes"] as? [String] ?? []).filter { !$0.isEmpty }
        if prefixes.isEmpty { sendTrackState("browser", "failed", "no bundle_prefixes given") }
        else { DispatchQueue.global().async(group: group) { browser.start(prefixes: prefixes, callPrefixes: (b["call_prefixes"] as? [String]) ?? [], watchElsewhere: b["watch_elsewhere"] as? Bool ?? true) } }
    }
    group.wait()
}

func stopCapture() { mic.stop(); browser.stop() }

func feedFile(path: String, track: String, realtime: Bool) throws -> (Int, Int) {
    let f = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    let fmt = f.processingFormat
    let block = AVAudioFrameCount(fmt.sampleRate / 50)  // 20ms ずつ
    let chunker = PCMChunker(track: track)
    let t0 = nowNs()
    var done: Int64 = 0
    while f.framePosition < f.length, let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: block) {
        try f.read(into: buf, frameCount: min(block, AVAudioFrameCount(f.length - f.framePosition)))
        if buf.frameLength == 0 { break }
        let offset = UInt64(Double(done) / fmt.sampleRate * 1e9)
        if realtime { let target = t0 + offset; let now = nowNs(); if target > now { usleep(useconds_t((target - now) / 1000)) } }
        chunker.push(buf, hostNs: t0 + offset)
        done += Int64(buf.frameLength)
    }
    return (chunker.chunksEmitted, chunker.peakAbs)
}

/// 音声ファイルを 16kHz・モノラル・s16le（ヘッダーなし）に変換して書く。長さ（ms）を返す
func decodeToPcm16k(path: String, out: String) throws -> Int {
    let f = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    let src = f.processingFormat
    let dst = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
    guard let conv = AVAudioConverter(from: src, to: dst) else { throw HelperError.fatal("cannot convert from \(src)") }
    conv.downmix = true
    FileManager.default.createFile(atPath: out, contents: nil)
    guard let h = FileHandle(forWritingAtPath: out) else { throw HelperError.fatal("cannot write \(out)") }
    defer { try? h.close() }
    guard let inBuf = AVAudioPCMBuffer(pcmFormat: src, frameCapacity: 32768) else { throw HelperError.fatal("buffer") }
    var total = 0
    var ended = false
    while true {
        guard let outBuf = AVAudioPCMBuffer(pcmFormat: dst, frameCapacity: 16384) else { throw HelperError.fatal("buffer") }
        var err: NSError?
        let st = conv.convert(to: outBuf, error: &err) { _, status in
            if ended { status.pointee = .endOfStream; return nil }
            if f.framePosition >= f.length { ended = true; status.pointee = .endOfStream; return nil }
            do { try f.read(into: inBuf, frameCount: min(inBuf.frameCapacity, AVAudioFrameCount(f.length - f.framePosition))) } catch { ended = true; status.pointee = .endOfStream; return nil }
            if inBuf.frameLength == 0 { ended = true; status.pointee = .endOfStream; return nil }
            status.pointee = .haveData
            return inBuf
        }
        if st == .error { throw HelperError.fatal("convert: \(err?.localizedDescription ?? "error")") }
        let n = Int(outBuf.frameLength)
        if n > 0, let p = outBuf.int16ChannelData?[0] {
            h.write(Data(bytes: p, count: n * 2))
            total += n
        }
        if st == .endOfStream || (st == .inputRanDry && ended) { break }
    }
    return total * 1000 / 16000
}

// ---- 命令の処理 ----
let inflight = DispatchGroup()

func handle(_ line: String) {
    guard let data = line.data(using: .utf8),
          let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        logEvent("error", "invalid JSON line ignored: \(line.prefix(200))")
        return
    }
    guard let id = msg["id"] as? String ?? (msg["id"] as? NSNumber)?.stringValue else {
        logEvent("error", "command without id ignored: \(line.prefix(200))")
        return
    }
    let cmd = msg["cmd"] as? String ?? ""
    switch cmd {
    case "hello":
        sendAck(id, readyInfo())
    case "list_inputs":
        DispatchQueue.global().async { sendAck(id, ["inputs": listInputs()]) }
    case "default_audio_target":
        // Launch Services の関連付けを照会するだけ。アプリ起動・Apple Event は行わない。
        let raw = msg["url"] as? String ?? ""
        DispatchQueue.main.async {
            guard let url = URL(string: raw), ["https", "http"].contains(url.scheme?.lowercased() ?? ""),
                  let app = NSWorkspace.shared.urlForApplication(toOpen: url),
                  let bundle = Bundle(url: app)?.bundleIdentifier,
                  let target = browserDefs.first(where: { $0.appBundleIDs.contains(bundle) }) else {
                sendAck(id, ["name": NSNull()]); return
            }
            sendAck(id, ["name": target.name])
        }
    case "list_browsers":
        DispatchQueue.main.async {
            var result: [String: Any] = ["browsers": listBrowsers()]
            if let raw = msg["url"] as? String, let url = URL(string: raw),
               ["https", "http"].contains(url.scheme?.lowercased() ?? ""),
               let app = NSWorkspace.shared.urlForApplication(toOpen: url),
               let bundle = Bundle(url: app)?.bundleIdentifier,
               let target = browserDefs.first(where: { $0.appBundleIDs.contains(bundle) }) {
                result["name"] = target.name
            }
            sendAck(id, result)
        }
    case "start_capture":
        captureQueue.async { startCapture(msg); sendAck(id) }
    case "list_capture_targets":
        inflight.enter()
        Task.detached {
            defer { inflight.leave() }
            do { sendAck(id, try await CaptureTargets.list()) }
            catch let e as HelperError { sendError(id, kind: e.kind, e.message) }
            catch { sendError(id, kind: "retryable", "\(error)") }
        }
    case "screen_access":
        // 画面収録の許可（この補助プロセスを起動したアプリ＝myrec 本体の許可）。request なら macOS に尋ねさせ、一覧に myrec を載せる
        let request = msg["request"] as? Bool ?? false
        DispatchQueue.main.async {
            var granted = CGPreflightScreenCaptureAccess()
            if !granted && request { granted = CGRequestScreenCaptureAccess() }
            sendAck(id, ["granted": granted])
        }
    case "capture_still":
        guard let path = msg["path"] as? String, !path.isEmpty, let kind = msg["kind"] as? String, let tid = (msg["target_id"] as? NSNumber)?.intValue else {
            sendError(id, kind: "fatal", "missing path/kind/target_id"); return
        }
        let maxSide = (msg["max_side"] as? NSNumber)?.intValue ?? 1920
        inflight.enter()
        Task.detached {
            defer { inflight.leave() }
            do { sendAck(id, try await CaptureTargets.still(kind: kind, id: tid, path: path, maxSide: maxSide)) }
            catch let e as HelperError { sendError(id, kind: e.kind, e.message) }
            catch { sendError(id, kind: "retryable", "\(error)") }
        }
    case "switch_browser":
        // 録音を続けたまま、取り込むブラウザだけを替える（マイクはそのまま）
        let prefixes = (msg["bundle_prefixes"] as? [String] ?? []).filter { !$0.isEmpty }
        guard !prefixes.isEmpty else { sendError(id, kind: "fatal", "missing bundle_prefixes"); return }
        let watch = msg["watch_elsewhere"] as? Bool ?? true
        captureQueue.async {
            browser.candidates = elsewhereCandidates
            browser.start(prefixes: prefixes, callPrefixes: (msg["call_prefixes"] as? [String]) ?? [], watchElsewhere: watch,
                          reuseActive: msg["reuse_active"] as? Bool ?? false)
            sendAck(id, ["browser_running": browser.hasActiveTap, "mic_running": mic.isRunning])
        }
    case "prepare_caption_languages":
        inflight.enter()
        Task.detached {
            defer { inflight.leave() }
            do {
                try await SpeechEngines.prepareCaptionLanguages()
                sendAck(id, ["ready": true])
            } catch {
                sendError(id, kind: "retryable", "caption languages unavailable")
            }
        }
    case "stop_capture":
        captureQueue.async { stopCapture(); sendAck(id) }
    case "transcribe":
        guard let path = msg["path"] as? String, !path.isEmpty else { sendError(id, kind: "fatal", "missing path"); return }
        let locale = msg["locale"] as? String ?? "ja-JP"
        let engine = msg["engine"] as? String ?? "auto"
        let hints = (msg["hints"] as? [String] ?? []).prefix(200).map { String($0.prefix(50)) }
        inflight.enter()
        Task.detached {
            defer { inflight.leave() }
            do {
                let r = try await SpeechEngines.transcribe(path: path, locale: locale, engine: engine, hints: Array(hints))
                sendAck(id, ["text": r.text, "engine": r.engine, "seconds": NSDecimalNumber(string: String(format: "%.3f", r.seconds))])
            } catch let e as HelperError {
                sendError(id, kind: e.kind, e.message)
            } catch {
                sendError(id, kind: "retryable", "\(error)")
            }
        }
    case "engine_health":
        let locale = msg["locale"] as? String ?? "ja-JP"
        inflight.enter()
        Task.detached {
            defer { inflight.leave() }
            sendAck(id, await SpeechEngines.health(locale: locale))
        }
    case "decode_audio":
        // 17.32 ボットの録音などを 16kHz・モノラル・s16le の生の PCM に書き出す（字幕の抜けを埋めるため）
        guard let path = msg["path"] as? String, let out = msg["out"] as? String else { sendError(id, kind: "fatal", "missing path/out"); return }
        inflight.enter()
        DispatchQueue.global().async {
            defer { inflight.leave() }
            do { sendAck(id, ["duration_ms": try decodeToPcm16k(path: path, out: out)]) }
            catch let e as HelperError { sendError(id, kind: e.kind, e.message) }
            catch { sendError(id, kind: "fatal", "cannot decode \(path): \(error.localizedDescription)") }
        }
    case "_feed_file":
        // 試験用（契約外の拡張）：WAV などを読み、本物の取得と同じ変換・分割を通して audio 事件を出す
        guard let path = msg["path"] as? String else { sendError(id, kind: "fatal", "missing path"); return }
        let track = msg["track"] as? String ?? "mic"
        let realtime = msg["realtime"] as? Bool ?? false
        inflight.enter()
        DispatchQueue.global().async {
            defer { inflight.leave() }
            do { let (n, peak) = try feedFile(path: path, track: track, realtime: realtime); sendAck(id, ["chunks": n, "peak": peak]) }
            catch { sendError(id, kind: "fatal", "cannot read \(path): \(error.localizedDescription)") }
        }
    case "permissions":
        // 許可の状態（音声の確認画面用）。システムオーディオ録音は OS に問い合わせる方法がないので、実際に取り込んで確かめる
        inflight.enter()
        DispatchQueue.global().async { defer { inflight.leave() }; sendAck(id, permissionStatus()) }
    case "request_permission":
        let kind = msg["kind"] as? String ?? ""
        inflight.enter()
        Task.detached {
            defer { inflight.leave() }
            switch kind {
            case "mic":
                if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
                    _ = await AVCaptureDevice.requestAccess(for: .audio)
                }
            case "speech":
                _ = await SpeechEngines.legacyAuthorization(request: true)
            default:
                sendError(id, kind: "fatal", "unknown permission: \(kind)"); return
            }
            sendAck(id, permissionStatus())
        }
    case "list_events":
        let hours = (msg["hours"] as? NSNumber)?.doubleValue ?? 12
        guard hours > 0, hours <= 24 * 31 else { sendError(id, kind: "fatal", "hours must be in (0, 744]"); return }
        inflight.enter()
        DispatchQueue.global().async { defer { inflight.leave() }; sendAck(id, listEvents(hours: hours)) }
    case "find_meeting_url":
        let name = msg["browser"] as? String ?? ""
        guard supportedURLBrowsers.contains(name) else {
            sendError(id, kind: "fatal", "unsupported browser: \(name) (supported: \(supportedURLBrowsers.joined(separator: ", ")))"); return
        }
        inflight.enter()
        DispatchQueue.global().async { defer { inflight.leave() }; sendAck(id, findMeetingURL(browser: name)) }
    case "list_calendars":
        inflight.enter()
        DispatchQueue.global().async { defer { inflight.leave() }; calendarWatch.start(); sendAck(id, listCalendars()) }
    case "list_events_range":
        guard let s = msg["start"] as? String, let e = msg["end"] as? String, let sd = parseDate(s), let ed = parseDate(e), ed > sd,
              ed.timeIntervalSince(sd) <= 100 * 86400 else { sendError(id, kind: "fatal", "start/end が正しくありません（100 日まで）"); return }
        let ids = msg["calendars"] as? [String]
        inflight.enter()
        DispatchQueue.global().async { defer { inflight.leave() }; sendAck(id, listEventsRange(start: sd, end: ed, calendarIds: ids)) }
    case "save_event":
        inflight.enter()
        DispatchQueue.global().async {
            defer { inflight.leave() }
            do { sendAck(id, try saveEvent(msg["event"] as? [String: Any] ?? [:])) }
            catch let e as HelperError { sendError(id, kind: e.kind, e.message) }
            catch { sendError(id, kind: "fatal", error.localizedDescription) }
        }
    case "delete_event":
        let eid = msg["event_id"] as? String ?? ""
        inflight.enter()
        DispatchQueue.global().async {
            defer { inflight.leave() }
            do { try deleteEvent(id: eid, future: (msg["span"] as? String) == "future"); sendAck(id) }
            catch let e as HelperError { sendError(id, kind: e.kind, e.message) }
            catch { sendError(id, kind: "fatal", error.localizedDescription) }
        }
    case "watch_calls":
        // 会議の見張り（17.13）。on=true の間、マイクを使うアプリを call_activity 事件で知らせる
        callWatch.setEnabled(msg["on"] as? Bool ?? false)
        sendAck(id)
    case "_audio_processes":
        // 試験用（契約外の拡張）：音を使っている全プロセスと、その持ち主
        DispatchQueue.global().async {
            let list: [[String: Any]] = audioProcesses().map { p in
                let o = resolveOwner(pid: p.pid, bundleID: p.bundleID)
                return ["pid": p.pid, "bundle_id": p.bundleID, "input": processIsRunningInput(p.id), "output": processIsRunningOutput(p.id),
                        "owner": o?.bundle ?? NSNull(), "owner_name": o?.name ?? NSNull()]
            }
            sendAck(id, ["processes": list, "apps": callWatch.sample()])
        }
    case "_match_url":
        // 試験用（契約外の拡張）：会議 URL の判定だけを行う
        let text = msg["text"] as? String ?? ""
        sendAck(id, ["url": matchMeetingURL(text) ?? NSNull()])
    case "shutdown":
        captureQueue.async {
            stopCapture()
            sendAck(id)
            Out.flush()
            exit(0)
        }
    default:
        sendError(id, kind: "fatal", "unknown command: \(cmd)")
    }
}

// ---- 起動 ----
Out.emit(["t": "ready"].merging(readyInfo()) { a, _ in a })

let reader = Thread {
    while let line = readLine(strippingNewline: true) {
        let s = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { continue }
        handle(s)
    }
    // stdin が閉じた（コアが終了した）：取得を止め、走っている認識を少し待って終わる
    stderrLog("stdin closed; shutting down")
    captureQueue.sync { stopCapture() }
    _ = inflight.wait(timeout: .now() + 30)
    Out.flush()
    exit(0)
}
reader.start()
dispatchMain()


// ---- 許可の状態 ----
func permissionStatus() -> [String: Any] {
    func av(_ s: AVAuthorizationStatus) -> String {
        switch s { case .authorized: return "granted"; case .denied: return "denied"; case .restricted: return "restricted"; case .notDetermined: return "undetermined"; @unknown default: return "unknown" }
    }
    func sp(_ s: SFSpeechRecognizerAuthorizationStatus) -> String {
        switch s { case .authorized: return "granted"; case .denied: return "denied"; case .restricted: return "restricted"; case .notDetermined: return "undetermined"; @unknown default: return "unknown" }
    }
    var cal = "unknown"
    if #available(macOS 14.0, *) {
        switch EKEventStore.authorizationStatus(for: .event) {
        case .fullAccess, .authorized: cal = "granted"
        case .denied: cal = "denied"
        case .restricted: cal = "restricted"
        case .notDetermined: cal = "undetermined"
        case .writeOnly: cal = "denied"
        @unknown default: cal = "unknown"
        }
    }
    var speechNeeded = true
    if #available(macOS 26.0, *), SpeechTranscriber.isAvailable { speechNeeded = false }
    return [
        "mic": av(AVCaptureDevice.authorizationStatus(for: .audio)),
        "speech": speechNeeded ? sp(SFSpeechRecognizer.authorizationStatus()) : "not_needed",
        "calendar": cal,
        "systemAudio": "test",
    ]
}
