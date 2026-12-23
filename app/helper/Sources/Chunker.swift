// 任意の形式の音声バッファーを 16kHz・モノラル・s16le に変換し、100ms ずつ audio 事件として送る
import Foundation
import AVFoundation

final class PCMChunker {
    static let rate = 16000.0
    static let chunkSamples = 1600                      // 100ms
    static let nsPerSample: UInt64 = 62_500             // 1e9 / 16000
    static let gapToleranceNs: Int64 = 40_000_000       // これ以上ずれたら途切れとみなして詰め直す

    let track: String
    private let dst = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true)!
    private var converter: AVAudioConverter?
    private var srcFormat: AVAudioFormat?
    private var pending: [Int16] = []
    private var pendingStartNs: UInt64 = 0
    private var expectedNextNs: UInt64?
    private var warnedConvert = false

    // 無音の監視（許可がないとタップは無音を返すため）
    private var silentChunks = 0
    private var everNonZero = false
    private let silenceWarnAfter: Int?          // 何塊（100ms）無音が続いたら警告するか
    private var silenceWarned = false
    var chunksEmitted = 0
    /// これまでの最大振幅（録り始めが完全な無音かを確かめるため）
    private(set) var peakAbs: Int = 0
    private(set) var browserSignal = BrowserSignal()
    /// 3チャンネル以上の入力では、いちばん音の大きいチャンネルだけを使う
    /// （エコー除去をオンにすると、処理済みの声は1チャンネルにしか入らず、残りは 0 になるため。
    ///   全チャンネルを混ぜる変換は、チャンネル配置が分からないと無音を返すことがある）
    private var chanEnergy: [Double] = []
    private var bestChan = 0
    private var monoFormat: AVAudioFormat?

    init(track: String, warnSilenceAfterSeconds: Double? = nil) {
        self.track = track
        self.silenceWarnAfter = warnSilenceAfterSeconds.map { Int($0 * 10) }
    }

    /// buf の最初のサンプルの時刻（CLOCK_UPTIME_RAW ns）と一緒に渡す。同じスレッドから呼ぶこと。
    func push(_ inBuf: AVAudioPCMBuffer, hostNs: UInt64) {
        let buf = selectChannel(inBuf)
        let frames = Int(buf.frameLength)
        guard frames > 0 else { return }
        if srcFormat == nil || srcFormat! != buf.format {
            srcFormat = buf.format
            converter = AVAudioConverter(from: buf.format, to: dst)
            converter?.downmix = true
            pending.removeAll(keepingCapacity: true)
            expectedNextNs = nil
            if converter == nil {
                logEvent("error", "\(track): cannot convert from \(buf.format)")
            } else {
                stderrLog("\(track): source format \(buf.format)")
            }
        }
        guard let converter else { return }
        let srcRate = buf.format.sampleRate

        // 途切れ（またはタイムスタンプの跳び）を検知したら、端数を捨てて詰め直す
        if let exp = expectedNextNs, abs(Int64(bitPattern: hostNs &- exp)) > PCMChunker.gapToleranceNs {
            stderrLog("\(track): discontinuity \((Int64(bitPattern: hostNs &- exp)) / 1_000_000) ms; resync")
            converter.reset()
            pending.removeAll(keepingCapacity: true)
        }
        expectedNextNs = hostNs + UInt64(Double(frames) / srcRate * 1e9)

        let cap = AVAudioFrameCount(Double(frames) * PCMChunker.rate / srcRate) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: dst, frameCapacity: cap) else { return }
        var fed = false
        var err: NSError?
        let status = converter.convert(to: out, error: &err) { _, st in
            if fed { st.pointee = .noDataNow; return nil }
            fed = true; st.pointee = .haveData; return buf
        }
        if status == .error {
            if !warnedConvert { warnedConvert = true; logEvent("error", "\(track): convert failed: \(err?.localizedDescription ?? "?")") }
            return
        }
        let n = Int(out.frameLength)
        guard n > 0, let p = out.int16ChannelData?[0] else { return }

        // 各バッファーの時刻で、手持ちの先頭時刻を合わせ直す（長時間でも時計がずれないように）
        let k = UInt64(pending.count)
        pendingStartNs = hostNs >= k * PCMChunker.nsPerSample ? hostNs - k * PCMChunker.nsPerSample : 0
        pending.append(contentsOf: UnsafeBufferPointer(start: p, count: n))

        while pending.count >= PCMChunker.chunkSamples {
            let chunk = pending[0..<PCMChunker.chunkSamples]
            let data = chunk.withUnsafeBytes { Data($0) }   // リトルエンディアン（arm64 / x86_64 とも）
            checkSilence(chunk)
            Out.emit(["t": "audio", "track": track, "mono_ns": pendingStartNs, "pcm": data.base64EncodedString()])
            chunksEmitted += 1
            pending.removeFirst(PCMChunker.chunkSamples)
            pendingStartNs += UInt64(PCMChunker.chunkSamples) * PCMChunker.nsPerSample
        }
    }

    private func selectChannel(_ buf: AVAudioPCMBuffer) -> AVAudioPCMBuffer {
        let ch = Int(buf.format.channelCount)
        let frames = Int(buf.frameLength)
        guard ch > 2, frames > 0, let src = buf.floatChannelData else { return buf }
        if chanEnergy.count != ch { chanEnergy = Array(repeating: 0, count: ch); bestChan = 0 }
        let stride = buf.stride   // 非インターリーブなら 1、インターリーブならチャンネル数
        for c in 0..<ch {
            let p = buf.format.isInterleaved ? src[0] + c : src[c]
            var e = 0.0
            var i = 0
            while i < frames { let v = Double(p[i * stride]); e += v * v; i += 1 }
            chanEnergy[c] = chanEnergy[c] * 0.95 + e
        }
        // 基本は 1 チャンネル目（エコー除去の処理済みの声が入る）。そこが完全な無音のときだけ、音のあるチャンネルに切り替える
        // （音の大きさだけで選ぶと、エコー除去用の「スピーカーの音」のチャンネルを拾うおそれがある）
        if chanEnergy[bestChan] < 1e-12, let m = chanEnergy.indices.max(by: { chanEnergy[$0] < chanEnergy[$1] }), m != bestChan, chanEnergy[m] > 1e-12 {
            stderrLog("\(track): using input channel \(m + 1) of \(ch)")
            bestChan = m
        }
        if monoFormat == nil || monoFormat!.sampleRate != buf.format.sampleRate {
            monoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: buf.format.sampleRate, channels: 1, interleaved: false)
        }
        guard let mf = monoFormat, let out = AVAudioPCMBuffer(pcmFormat: mf, frameCapacity: AVAudioFrameCount(frames)), let dst = out.floatChannelData?[0] else { return buf }
        let p = buf.format.isInterleaved ? src[0] + bestChan : src[bestChan]
        for i in 0..<frames { dst[i] = p[i * stride] }
        out.frameLength = AVAudioFrameCount(frames)
        return out
    }

    private func checkSilence(_ chunk: ArraySlice<Int16>) {
        var peak = 0
        for v in chunk { let a = abs(Int(v)); if a > peak { peak = a } }
        peakAbs = max(peakAbs, peak)
        if track == "browser" { browserSignal.observe(peak: peak, elapsedChunks: chunksEmitted + 1) }
        guard let limit = silenceWarnAfter, !everNonZero, !silenceWarned else { return }
        if peak > 0 { everNonZero = true; return }
        silentChunks += 1
        if silentChunks >= limit {
            silenceWarned = true
            logEvent("warn", "\(track): audio has been digital silence for \(limit / 10) s (nothing playing, or system audio recording permission denied)")
        }
    }
}
