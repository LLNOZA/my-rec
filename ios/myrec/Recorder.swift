import AVFoundation

/// 同時翻訳中の区間に付ける印。epoch は訳す区間だけにある（TalkSession の番号）
struct TalkTag: Equatable {
    var language: String
    var epoch: Int?
}

/// 発言の区切りと、その区間の印。印を変えたら、そこまでの区間は前の印で閉じる
struct SegmentCutter {
    enum Event {
        case speaking(Bool)
        case segment(Recorder.Segment)
    }
    private var seg = Segmenter()
    private var tag: TalkTag?
    /// 中断していた分
    var shiftMs = 0.0
    var positionMs: Double { seg.positionMs + shiftMs }

    mutating func push(_ samples: [Int16]) -> [Event] { events(seg.push(samples)) }
    mutating func flush() -> [Event] { events(seg.flush()) }
    mutating func change(to next: TalkTag?) -> [Event] {
        let out = events(seg.cut(next == nil ? VadConfig() : .talk))
        tag = next
        return out
    }

    private func events(_ evs: [VadEvent]) -> [Event] {
        evs.map { e in
            switch e {
            case .start: return .speaking(true)
            case .end: return .speaking(false)
            case .segment(let a, let b, let s):
                return .segment(Recorder.Segment(startMs: a + Int(shiftMs), endMs: b + Int(shiftMs), samples: s, language: tag?.language, talkEpoch: tag?.epoch))
            }
        }
    }
}

/// マイクを 16kHz モノラルで取り込み、発言ごとに区切る。同時に、全体を m4a（AAC）で残す。
/// 画面を閉じても続く（Info.plist の UIBackgroundModes: audio）。電話などで止まった間は「中断」として知らせる
final class Recorder {
    struct Segment {
        let startMs: Int
        let endMs: Int
        let samples: [Int16]
        /// 認識する言語（nil は設定の言語）
        var language: String?
        /// 同時翻訳で訳す区間（TalkSession の番号）
        var talkEpoch: Int?
    }

    var onSegment: ((Segment) -> Void)?
    var onLevel: ((Float) -> Void)?
    var onSpeaking: ((Bool) -> Void)?
    /// true：止められた（電話・ほかのアプリ）、false：戻った
    var onInterrupted: ((Bool) -> Void)?
    /// 中断していた区間（録音の頭からの ms）
    var onGap: ((Int, Int) -> Void)?

    private let engine = AVAudioEngine()
    private var converter: AVAudioConverter?
    private let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(vadSampleRate), channels: 1, interleaved: true)!
    private var file: AVAudioFile?
    private var cutter = SegmentCutter()
    private let q = DispatchQueue(label: "jp.myrec.recorder")
    private var interruptedAt: Date?
    private var observers: [NSObjectProtocol] = []
    private var running = false

    struct StartError: LocalizedError {
        var message: String
        var errorDescription: String? { message }
    }

    static func requestMicPermission() async -> Bool {
        await withCheckedContinuation { c in AVAudioApplication.requestRecordPermission { c.resume(returning: $0) } }
    }

    func start(fileURL: URL) throws {
        let s = AVAudioSession.sharedInstance()
        try s.setCategory(.record, mode: .default, options: [])
        try s.setActive(true)
        try? FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        file = try AVAudioFile(
            forWriting: fileURL,
            settings: [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: vadSampleRate, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32000],
            commonFormat: .pcmFormatInt16, interleaved: true)
        try startEngine()
        running = true
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: s, queue: .main) { [weak self] n in self?.handleInterruption(n) })
        observers.append(nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            // マイクの切り替え（イヤホンの抜き差しなど）：取り込みを作り直す
            guard let self, self.running, self.interruptedAt == nil else { return }
            try? self.startEngine()
        })
    }

    private func startEngine() throws {
        let input = engine.inputNode
        input.removeTap(onBus: 0)
        engine.stop()
        let inFmt = input.outputFormat(forBus: 0)
        guard inFmt.sampleRate > 0, inFmt.channelCount > 0, let conv = AVAudioConverter(from: inFmt, to: outFormat) else {
            throw StartError(message: "マイクを使えません")
        }
        converter = conv
        let ratio = outFormat.sampleRate / inFmt.sampleRate
        input.installTap(onBus: 0, bufferSize: 4096, format: inFmt) { [weak self] buf, _ in
            guard let self, let conv = self.converter else { return }
            let cap = AVAudioFrameCount(Double(buf.frameLength) * ratio) + 64
            guard let out = AVAudioPCMBuffer(pcmFormat: self.outFormat, frameCapacity: cap) else { return }
            var fed = false
            var err: NSError?
            conv.convert(to: out, error: &err) { _, status in
                if fed {
                    status.pointee = .noDataNow
                    return nil
                }
                fed = true
                status.pointee = .haveData
                return buf
            }
            guard err == nil, out.frameLength > 0, let p = out.int16ChannelData else { return }
            let samples = Array(UnsafeBufferPointer(start: p[0], count: Int(out.frameLength)))
            self.q.async { self.process(samples, out) }
        }
        engine.prepare()
        try engine.start()
    }

    private func process(_ samples: [Int16], _ buf: AVAudioPCMBuffer) {
        try? file?.write(from: buf)
        onLevel?(Float(rms(samples[...])))
        handle(cutter.push(samples))
    }

    private func handle(_ evs: [SegmentCutter.Event]) {
        for e in evs {
            switch e {
            case .speaking(let on): onSpeaking?(on)
            case .segment(let s): onSegment?(s)
            }
        }
    }

    /// 同時翻訳の言語を変える・終える（nil）。取り込みと同じ列で、そこまでの区間を閉じてから変える
    func setTalk(_ tag: TalkTag?) {
        q.async { self.handle(self.cutter.change(to: tag)) }
    }

    private func handleInterruption(_ n: Notification) {
        guard running, let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            guard interruptedAt == nil else { return }
            interruptedAt = Date()
            q.async { self.handle(self.cutter.flush()) }
            onInterrupted?(true)
        } else {
            resumeAfterInterruption()
        }
    }

    /// 中断のあと、取り込みをやり直す（戻れなければ false）
    @discardableResult
    func resumeAfterInterruption() -> Bool {
        guard running, let since = interruptedAt else { return true }
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            try startEngine()
        } catch {
            return false
        }
        let elapsed = Date().timeIntervalSince(since) * 1000
        interruptedAt = nil
        q.async {
            let at = self.cutter.positionMs
            self.cutter.shiftMs += elapsed
            self.onGap?(Int(at), Int(at + elapsed))
        }
        onInterrupted?(false)
        return true
    }

    /// 止める。残りの区間を出し切り、ファイルを閉じる
    func stop() {
        guard running else { return }
        running = false
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        q.sync {
            self.handle(self.cutter.flush())
            self.file = nil
        }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
