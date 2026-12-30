// ブラウザ音声：Core Audio プロセスタップ + 非公開の集約機器 + IOProc
import Foundation
import AVFoundation
import CoreAudio
import AudioToolbox

private func caFail(_ what: String, _ st: OSStatus) -> HelperError {
    .retryable("\(what) failed (OSStatus \(st))")
}

/// 1つのタップ（対象プロセスの組が変わったら作り直す）
final class ProcessTap {
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private let ioQueue = DispatchQueue(label: "jp.myrec.helper.browser.io", qos: .userInteractive)
    private var buffers = 0   // ioQueue でだけ触る
    private var lastBufferNs: UInt64 = 0   // ioQueue でだけ触る
    private let createdNs = nowNs()
    var buffersReceived: Int { ioQueue.sync { buffers } }
    private var frames = 0            // ioQueue でだけ触る
    private var firstBufferNs: UInt64 = 0   // ioQueue でだけ触る
    /// 実際に届いている形式の周波数
    private(set) var sampleRate: Double = 0
    private let chunker: PCMChunker
    /// IOProc と同じキューで、実際に録音用に送った PCM の量・有音判定も取得する
    var delivery: (frames: Int, firstNs: UInt64, chunks: Int, hasSignal: Bool) {
        ioQueue.sync { (frames, firstBufferNs, chunker.chunksEmitted, chunker.browserSignal.confirmed) }
    }
    /// 最後に音のバッファーが来てから（まだ来ていなければ作ってから）の秒数
    var secondsSinceLastBuffer: Double {
        let last = ioQueue.sync { lastBufferNs }
        let ref = last == 0 ? createdNs : last
        let now = nowNs()
        return now > ref ? Double(now - ref) / 1e9 : 0
    }

    /// 集約機器の時計を出力機器から取ったか（false ならタップだけで作った）
    private(set) var clockFromOutput = false

    /// tapOnly: 出力機器を入れず、タップだけで集約機器を作る（時計もタップ）
    init(targets: [AudioObjectID], outputUID: String, outputRate: Double, tapOnly: Bool, mono: Bool, chunker: PCMChunker) throws {
        self.chunker = chunker
        var ok = false
        defer { if !ok { destroy() } }

        let desc = mono ? CATapDescription(monoMixdownOfProcesses: targets) : CATapDescription(stereoMixdownOfProcesses: targets)
        desc.uuid = UUID(); desc.name = "myrec-tap"; desc.isPrivate = true; desc.muteBehavior = .unmuted
        var st = AudioHardwareCreateProcessTap(desc, &tapID)
        guard st == noErr else { tapID = AudioObjectID(kAudioObjectUnknown); throw caFail("AudioHardwareCreateProcessTap", st) }

        var fa = caAddr(kAudioTapPropertyFormat); var asbd = AudioStreamBasicDescription()
        var sz = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        st = AudioObjectGetPropertyData(tapID, &fa, 0, nil, &sz, &asbd)
        guard st == noErr, AVAudioFormat(streamDescription: &asbd) != nil else { throw caFail("tap format", st) }
        let tapRate = asbd.mSampleRate

        // Bluetooth が通話用の音質（16kHz など）だと、出力機器の時計で動く集約機器はタップの形式（48kHz など）の
        // 3分の1しか音を受け取らず、途切れ途切れになる。周波数が違うときは、出力機器を入れずタップだけで作る
        let useOutput = !tapOnly && !outputUID.isEmpty && (outputRate <= 0 || outputRate == tapRate)
        func makeAgg(_ withOutput: Bool) -> OSStatus {
            var agg: [String: Any] = [
                kAudioAggregateDeviceNameKey: "myrec-tap-agg",
                kAudioAggregateDeviceUIDKey: UUID().uuidString,
                kAudioAggregateDeviceIsPrivateKey: true,
                kAudioAggregateDeviceIsStackedKey: false,
                kAudioAggregateDeviceTapAutoStartKey: true,
                kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: desc.uuid.uuidString]],
            ]
            if withOutput {
                agg[kAudioAggregateDeviceMainSubDeviceKey] = outputUID
                agg[kAudioAggregateDeviceSubDeviceListKey] = [[kAudioSubDeviceUIDKey: outputUID]]
            }
            return AudioHardwareCreateAggregateDevice(agg as CFDictionary, &aggID)
        }
        st = makeAgg(useOutput)
        guard st == noErr else { aggID = AudioObjectID(kAudioObjectUnknown); throw caFail("AudioHardwareCreateAggregateDevice", st) }
        clockFromOutput = useOutput
        // 出力機器の周波数を読み違えていた（作ってみたら違った）ときも、タップだけで作り直す
        if useOutput, case let r = nominalSampleRate(aggID), r > 0, r != tapRate {
            AudioHardwareDestroyAggregateDevice(aggID); aggID = AudioObjectID(kAudioObjectUnknown)
            st = makeAgg(false)
            guard st == noErr else { aggID = AudioObjectID(kAudioObjectUnknown); throw caFail("AudioHardwareCreateAggregateDevice (tap only)", st) }
            clockFromOutput = false
        }

        // 集約機器は出力機器の周波数で動く。Bluetooth が通話用の音質（16kHz など）だと、タップの形式（44.1kHz など）と違うので、
        // 実際に届く形式（集約機器の入力の流れ）に合わせる。合わせないと、届いた音を3倍速として扱い、音が短く・途切れてしまう
        let tapChannels = asbd.mChannelsPerFrame
        if let real = inputStreamFormat(aggID), real.mFormatID == kAudioFormatLinearPCM, real.mSampleRate > 0, real.mChannelsPerFrame > 0 {
            asbd = real
        } else {
            let aggRate = nominalSampleRate(aggID)
            if aggRate > 0 && aggRate != asbd.mSampleRate { asbd.mSampleRate = aggRate }
        }
        guard let fmt = AVAudioFormat(streamDescription: &asbd) else { throw caFail("tap format", -1) }
        sampleRate = asbd.mSampleRate
        logEvent("info", "browser tap: format \(Int(asbd.mSampleRate)) Hz \(asbd.mChannelsPerFrame) ch (tap reported \(Int(tapRate)) Hz \(tapChannels) ch, output \(Int(outputRate)) Hz, clock \(clockFromOutput ? "output device" : "tap only"))")

        st = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, ioQueue) { [unowned self] _, inData, inTime, _, _ in
            self.buffers += 1
            self.lastBufferNs = nowNs()
            if self.firstBufferNs == 0 { self.firstBufferNs = self.lastBufferNs }
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
            if let b = abl.first, fmt.streamDescription.pointee.mBytesPerFrame > 0 {
                self.frames += Int(b.mDataByteSize / fmt.streamDescription.pointee.mBytesPerFrame)
            }
            let ts = inTime.pointee
            let ns = ts.mFlags.contains(.hostTimeValid) ? hostTimeToNs(ts.mHostTime) : nowNs()
            guard let buf = AVAudioPCMBuffer(pcmFormat: fmt, bufferListNoCopy: inData, deallocator: nil) else { return }
            chunker.push(buf, hostNs: ns)
        }
        guard st == noErr else { procID = nil; throw caFail("AudioDeviceCreateIOProcIDWithBlock", st) }
        stderrLog("tap: starting aggregate device")
        st = AudioDeviceStart(aggID, procID)
        stderrLog("tap: started (OSStatus \(st))")
        guard st == noErr else { throw caFail("AudioDeviceStart", st) }
        ok = true
    }

    func destroy() {
        if let p = procID { AudioDeviceStop(aggID, p); AudioDeviceDestroyIOProcID(aggID, p); procID = nil }
        ioQueue.sync {}   // 走っている IOProc ブロックを待つ
        if aggID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggID); aggID = AudioObjectID(kAudioObjectUnknown) }
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID); tapID = AudioObjectID(kAudioObjectUnknown) }
    }
}

/// ブラウザ系統。2秒ごとに対象プロセスを見直し、変わったらタップを作り直す。
final class BrowserTrack {
    private let q = DispatchQueue(label: "jp.myrec.helper.browser")
    private var prefixes: [String] = []
    /// 17.28 通話のときだけ取り込むアプリ（Slack・LINE など。ふだんは通知の音しか出さない）。マイクを使っている間だけ足す
    private var callPrefixes: [String] = []
    private var timer: DispatchSourceTimer?
    private var tap: ProcessTap?
    private var targets: [AudioObjectID] = []
    private var outUID = ""
    private var outRate: Double = 0
    private var deviceListener: AudioObjectPropertyListenerBlock?
    private var deviceNames: [String] = []
    private var deviceChangePending = false
    private var silence = BrowserSilenceWatch()
    private var preferMono = false
    // 録音中の見張り：ブラウザが音を出しているのにバッファーが来ない状態
    private var stallRebuilds = 0
    private var lastStallRebuildNs: UInt64 = 0
    private var warnedNoAudio = false
    /// 作り直しても足りないとき、集約機器の作り方（出力機器の時計／タップだけ）を切り替える
    private var preferTapOnly = false
    static let stallSeconds = 10.0
    private var last: (String, String)?
    private var active = false
    private var everRan = false
    /// タップを作って3秒たっても音のバッファーが1つも来ないときに呼ぶ（q の外で）。true を返したら作り直す
    var onNoBuffers: (() -> Bool)?

    // ---- 選んだブラウザが鳴らず、別のブラウザが鳴っているかの見張り ----
    struct Candidate { let name: String; let prefixes: [String] }
    /// 見比べるブラウザ（名前と対象の接頭辞）。main で決める
    var candidates: () -> [Candidate] = { [] }
    private var watchElsewhere = true
    private var startedNs: UInt64 = 0
    private var selectedLastPlayingNs: UInt64 = 0
    private var otherSince: [String: UInt64] = [:]
    private var reportedElsewhere: String?
    /// 選んだブラウザがこれだけ鳴らず、別のブラウザがこれだけ鳴り続けたら知らせる
    static let elsewhereSeconds = 12.0

    func start(prefixes: [String], callPrefixes: [String] = [], watchElsewhere: Bool = true, reuseActive: Bool = false) {
        q.sync {
            // 同じ対象への手動再接続では、実信号が戻るまで警告を残す。
            if active, self.prefixes == prefixes, self.callPrefixes == callPrefixes, self.watchElsewhere == watchElsewhere {
                // 字幕の再開・言語変更だけなら録音を中断しない。手動のつなぎ直しは従来どおり。
                if reuseActive, tap != nil, !warnedNoAudio { return }
                rebuildLocked()
                return
            }
            stopLocked(emit: false)
            self.prefixes = prefixes
            self.callPrefixes = callPrefixes
            self.watchElsewhere = watchElsewhere
            startedNs = nowNs(); selectedLastPlayingNs = 0; otherSince = [:]; reportedElsewhere = nil
            active = true
            last = nil; targets = []; outUID = ""; outRate = 0; everRan = false
            stallRebuilds = 0; lastStallRebuildNs = 0; warnedNoAudio = false; preferTapOnly = false
            preferMono = false
            deviceChangePending = false
            deviceNames = audioDeviceNames()
            let info = defaultOutputInfo()
            logEvent("info", "browser: start prefixes=\(prefixes) output=\(info.name) \(Int(info.rate)) Hz devices=\(deviceNames)")
            addDeviceListenerLocked()
            rescanLocked()
            let t = DispatchSource.makeTimerSource(queue: q)
            t.schedule(deadline: .now() + 2, repeating: 2, leeway: .milliseconds(200))
            t.setEventHandler { [weak self] in self?.rescanLocked() }
            t.resume()
            timer = t
        }
    }

    var hasActiveTap: Bool { q.sync { active && tap != nil } }

    func stop() { q.sync { stopLocked(emit: true) } }

    private func stopLocked(emit: Bool) {
        guard active else { return }
        timer?.cancel(); timer = nil
        removeDeviceListenerLocked()
        tap?.destroy(); tap = nil
        active = false
        if warnedNoAudio { warnedNoAudio = false; Out.emit(["t": "browser_audio", "ok": true, "detail": "stopped"]) }
        if let event = silence.stop()?.event { Out.emit(event) }
        if emit { setState("stopped", nil) }
    }

    private func setState(_ state: String, _ detail: String?) {
        let key = (state, detail ?? "")
        if let l = last, l == key { return }
        last = key
        sendTrackState("browser", state, detail)
    }

    /// タップを作り直す
    func rebuild() {
        q.async { [weak self] in
            guard let self, self.active else { return }
            logEvent("info", "browser: rebuilding tap")
            self.rebuildLocked()
        }
    }

    /// 音声機器がつながった・切れたら、タップを作り直す（Bluetooth ヘッドセットの接続・切断など）
    private func addDeviceListenerLocked() {
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self, self.active else { return }
            let names = audioDeviceNames()
            guard names != self.deviceNames else { return }
            let added = names.filter { !self.deviceNames.contains($0) }, removed = self.deviceNames.filter { !names.contains($0) }
            self.deviceNames = names
            logEvent("info", "audio devices changed: +\(added) -\(removed); rebuilding browser tap")
            // Bluetooth の接続・通話モード移行で続けて届く通知は、次の2秒ごとの確認でまとめる。
            self.deviceChangePending = true
        }
        var a = caAddr(kAudioHardwarePropertyDevices)
        let st = AudioObjectAddPropertyListenerBlock(systemObject, &a, q, block)
        if st == noErr { deviceListener = block } else { logEvent("warn", "browser: cannot watch audio devices (OSStatus \(st))") }
    }

    private func removeDeviceListenerLocked() {
        guard let b = deviceListener else { return }
        var a = caAddr(kAudioHardwarePropertyDevices)
        AudioObjectRemovePropertyListenerBlock(systemObject, &a, q, b)
        deviceListener = nil
    }

    private var quietRescan = false
    private func rebuildLocked() {
        tap?.destroy(); tap = nil
        targets = []; last = nil
        quietRescan = true
        rescanLocked()
        quietRescan = false
    }

    /// ブラウザが音を出しているのに、タップにバッファーが来ない状態を見張る（2秒ごと）
    /// 届いた量を測る区切り（タップを作り直したら消す）
    private var rateMark: (tap: ObjectIdentifier, frames: Int, ns: UInt64)?
    static let rateWindowSeconds = 10.0
    static let minDeliveryRatio = 0.7

    /// ブラウザが音を出しているのに、タップに音が来ない・少ししか来ない状態を見張る（2秒ごと）
    private func watchLocked(_ procs: [AudioProcess]) {
        guard let t = tap else { return }
        let now = nowNs()
        let age = t.secondsSinceLastBuffer
        let d = t.delivery
        // Chrome が何も鳴らしていないときはバッファーが来なくても異常としない。音を出しているときだけ見る
        let playing = { procs.filter { processIsRunningOutput($0.id) } }

        if silence.checking, let action = silence.observe(chunks: d.chunks, hasSignal: d.hasSignal, playing: age < 2 && !playing().isEmpty) {
            if action == .retry {
                // 周波数の異なる Bluetooth では時計を切り替えられないため、タップのミックス方法も変える。
                preferTapOnly = t.clockFromOutput
                preferMono.toggle()
                logEvent("warn", "browser: no signal after audio device change; retrying tap (mono=\(preferMono))")
                rebuildLocked()
                return
            }
            if let event = action.event {
                logEvent(action == .warn ? "warn" : "info", "browser: silence after audio device change: \(action)")
                Out.emit(event)
            }
        }

        if age >= BrowserTrack.stallSeconds {
            rateMark = nil
            let p = playing()
            guard !p.isEmpty else { return }
            stall(p, "no audio buffers for \(Int(age)) s", now)
            return
        }
        guard age < 2 else { return }

        // 来ている量が、経った時間に見合うか（作り直したあと、形式がずれて少ししか来ないことがあった）
        let id = ObjectIdentifier(t)
        guard d.firstNs != 0, t.sampleRate > 0 else { return }
        guard let m = rateMark, m.tap == id else {
            rateMark = (id, d.frames, now)
            return
        }
        let sec = Double(now - m.ns) / 1e9
        guard sec >= BrowserTrack.rateWindowSeconds else { return }
        rateMark = (id, d.frames, now)
        let ratio = Double(d.frames - m.frames) / t.sampleRate / sec
        if ratio >= BrowserTrack.minDeliveryRatio {
            if warnedNoAudio {
                warnedNoAudio = false
                logEvent("info", "browser: audio resumed (\(Int(ratio * 100))% of real time)")
                Out.emit(["t": "browser_audio", "ok": true, "detail": "resumed"])
            }
            stallRebuilds = 0
            return
        }
        let p = playing()
        guard !p.isEmpty else { return }
        stall(p, "only \(Int(ratio * 100))% of audio arriving (\(String(format: "%.1f", Double(d.frames - m.frames) / t.sampleRate)) s in \(Int(sec)) s at \(Int(t.sampleRate)) Hz)", now)
    }

    /// 来ない・足りない：作り直す（1回目はすぐ、以後30秒おき）。作り直しても続けば警告を出す
    private func stall(_ playing: [AudioProcess], _ why: String, _ now: UInt64) {
        let wait: UInt64 = stallRebuilds == 0 ? 0 : 30_000_000_000
        guard now >= lastStallRebuildNs + wait else { return }
        let out = defaultOutputInfo()
        logEvent("warn", "browser: \(why) while \(playing.map { "\($0.bundleID)[\($0.pid)]" }.joined(separator: ", ")) is playing; output=\(out.name) \(Int(out.rate)) Hz; rebuilding tap (attempt \(stallRebuilds + 1))")
        if stallRebuilds >= 1 && !warnedNoAudio {
            warnedNoAudio = true
            Out.emit(["t": "browser_audio", "ok": false, "detail": "\(why); output=\(out.name) \(Int(out.rate)) Hz"])
        }
        // 今の作り方で足りないなら、次は逆の作り方で試す
        if let t = tap { preferTapOnly = t.clockFromOutput }
        stallRebuilds += 1
        lastStallRebuildNs = now
        rateMark = nil
        rebuildLocked()
    }

    /// 選んだブラウザは音を出していないのに、別のブラウザが音を出し続けていたら、事件 browser_elsewhere を出す（2秒ごと）
    /// 会議の画面（Meet・Zoom・Teams のタブ）は通話のあいだ音の出力を開いたままなので、IsRunningOutput で見分けられる
    private func watchElsewhereLocked(_ procs: [AudioProcess]) {
        guard watchElsewhere else { return }
        let now = nowNs()
        if procs.contains(where: { processIsRunningOutput($0.id) }) {
            selectedLastPlayingNs = now
            otherSince = [:]
            if reportedElsewhere != nil {
                reportedElsewhere = nil
                Out.emit(["t": "browser_elsewhere", "ok": true])
            }
            return
        }
        let me = getpid()
        let all = audioProcesses().filter { $0.pid != me && !$0.bundleID.isEmpty }
        var playing: [String: [String]] = [:]
        // 17.28 取り込み先には会議アプリも入っている。もう取り込んでいるブラウザは「別の所」に数えない
        for c in candidates() where c.name != "Safari" && !Set(c.prefixes).isSubset(of: Set(prefixes)) {
            let group = all.filter { p in c.prefixes.contains { !$0.isEmpty && p.bundleID.hasPrefix($0) } }
            // 動画の再生だけで対象を変更しない。通話のマイク使用がある候補に限る。
            let hit = group.contains { processIsRunningInput($0.id) }
                && group.contains { processIsRunningOutput($0.id) }
            if hit { playing[c.name] = c.prefixes }
        }
        otherSince = otherSince.filter { playing[$0.key] != nil }
        for n in playing.keys where otherSince[n] == nil { otherSince[n] = now }
        let silentFrom = max(selectedLastPlayingNs, startedNs)
        let silent = now > silentFrom ? Double(now - silentFrom) / 1e9 : 0
        // 複数の通話候補があるときは自動で決めない。Safari の共有音声も推測に使わない。
        guard playing.count == 1, silent >= BrowserTrack.elsewhereSeconds,
              let (name, since) = otherSince.min(by: { $0.value < $1.value }),
              Double(now - since) / 1e9 >= BrowserTrack.elsewhereSeconds,
              reportedElsewhere != name, let p = playing[name] else { return }
        reportedElsewhere = name
        logEvent("warn", "browser: selected \(prefixes) silent for \(Int(silent)) s while \(name) is playing")
        Out.emit(["t": "browser_elsewhere", "ok": false, "name": name, "bundle_prefixes": p, "silent_seconds": Int(silent)])
    }

    private func rescanLocked() {
        guard active else { return }
        var procs = matchingProcesses(prefixes)
        // 17.28 通話中（そのアプリのどれかのプロセスがマイクを使っている）のアプリだけ足す。2 秒ごとに見直す
        for cp in callPrefixes where !cp.isEmpty {
            let group = matchingProcesses([cp])
            if group.contains(where: { processIsRunningInput($0.id) }) {
                procs += group.filter { g in !procs.contains { $0.id == g.id } }
            }
        }
        watchElsewhereLocked(procs)
        let found = procs.map(\.id).sorted()
        let info = defaultOutputInfo()
        let ou = info.uid
        let targetsChanged = found != targets
        let rateChanged = info.rate != 0 && info.rate != outRate && ou == outUID
        let routeChanged = deviceChangePending || ou != outUID || rateChanged
        guard targetsChanged || routeChanged || (tap == nil && !found.isEmpty) else {
            watchLocked(procs)
            return
        }

        if quietRescan {
            // 作り直し：理由はもう記録している
        } else if targetsChanged && (everRan || !targets.isEmpty) {
            logEvent("info", "browser targets changed: \(targets.count) → \(found.count)")
        } else if ou != outUID && !outUID.isEmpty {
            logEvent("info", "default output device changed to \(info.name) (\(Int(info.rate)) Hz); rebuilding browser tap")
        } else if rateChanged {
            logEvent("info", "output sample rate changed \(Int(outRate)) → \(Int(info.rate)) Hz (\(info.name)); rebuilding browser tap")
        }
        tap?.destroy(); tap = nil
        rateMark = nil
        silence.tapReplaced()
        if routeChanged && everRan {
            silence.routeChanged()
            preferMono = false
        }
        deviceChangePending = false
        targets = found; outUID = ou; outRate = info.rate

        if found.isEmpty {
            setState("failed", "no process for \(prefixes.joined(separator: ", "))")
            return
        }
        stderrLog("browser targets: " + procs.map { "\($0.bundleID)[\($0.pid)]" }.joined(separator: ", "))
        do {
            let chunker = PCMChunker(track: "browser", warnSilenceAfterSeconds: everRan ? nil : 5)
            tap = try ProcessTap(targets: found, outputUID: ou, outputRate: info.rate, tapOnly: preferTapOnly, mono: preferMono, chunker: chunker)
            everRan = true
            let t = tap
            q.asyncAfter(deadline: .now() + 3) { [weak self] in
                guard let self, self.active, let t, self.tap === t, t.buffersReceived == 0 else { return }
                logEvent("warn", "browser: tap delivered no audio buffers in 3 s (system audio recording permission denied, output device not running, or blocked by mic voice processing)")
                // エコー除去と同時だとタップに音が来ない Mac がある。エコー除去を切れたら、タップを作り直す
                if let cb = self.onNoBuffers {
                    DispatchQueue.global().async { [weak self] in
                        if cb() { self?.rebuild() }
                    }
                }
            }
            let names = Array(Set(procs.map(\.bundleID))).sorted().joined(separator: ", ")
            setState("running", "\(names) (\(found.count) processes)")
        } catch {
            // モノのタップを作れない場合も元の方法で再開できるようにする
            if preferMono { preferMono = false; preferTapOnly = true }
            // 次の見直し（2秒後）でもう一度試す
            setState("failed", "\(error)")
        }
    }
}
