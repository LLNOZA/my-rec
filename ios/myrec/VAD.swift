import Foundation

// 発言の区切り（app/core/src/vad.rs・app/ui/src/capture/vad.ts と同じ決まり）。
// 30ms ごとに判定し、無音 600ms で区間を閉じる。15 秒を超えたら直近の短い無音で切る。300ms 未満は捨てる。前後に 150ms の余白。

let vadSampleRate = 16000
let vadFrame = 480 // 30ms

struct VadConfig {
    var endSilenceMs = 600.0
    var maxSegmentMs = 15000.0
    var minSegmentMs = 300.0
    var startFrames = 3
    var padMs = 150.0

    /// 同時翻訳中。訳を早く出すため短く区切る（Mac の app/core/src/session.rs の current_vad と同じ値）
    static let talk = VadConfig(endSilenceMs: 420, maxSegmentMs: 4500)
}

enum VadEvent: Equatable {
    case start
    case segment(startMs: Int, endMs: Int, samples: [Int16])
    case end
}

func rms(_ frame: ArraySlice<Int16>) -> Double {
    if frame.isEmpty { return 0 }
    var s = 0.0
    for v in frame {
        let x = Double(v) / 32768
        s += x * x
    }
    return (s / Double(frame.count)).squareRoot()
}

/// 雑音の大きさを追いかけ、その数倍を超えたら声とみなす
struct AdaptiveEnergyDetector {
    var floor = 0.003
    var min = 0.006
    var ratio = 3.0

    mutating func isVoice(_ frame: ArraySlice<Int16>) -> Bool {
        let r = rms(frame)
        let voiced = r > Swift.max(min, floor * ratio)
        // 声でないときだけ雑音を学ぶ（下がるのは速く、上がるのはゆっくり）
        if !voiced { floor = r < floor ? floor * 0.9 + r * 0.1 : floor * 0.995 + r * 0.005 }
        return voiced
    }
}

struct Segmenter {
    var cfg = VadConfig()
    var det = AdaptiveEnergyDetector()
    private var pending: [Int16] = []
    private var framesDone = 0
    private var pre: [Int16] = []
    private var inSpeech = false
    private var voicedRun = 0
    private var silenceMs = 0.0
    private var seg: [Int16] = []
    private var segStartMs = 0.0
    private var lastGap: Int?
    private var gapRun = 0

    init(cfg: VadConfig = VadConfig()) { self.cfg = cfg }

    private var frameMs: Double { Double(vadFrame) * 1000 / Double(vadSampleRate) }
    private var padSamples: Int { Int(cfg.padMs * Double(vadSampleRate) / 1000) }
    var positionMs: Double { Double(framesDone) * frameMs }

    mutating func push(_ pcm: [Int16]) -> [VadEvent] {
        pending.append(contentsOf: pcm)
        var out: [VadEvent] = []
        let fm = frameMs
        var offset = 0
        while pending.count - offset >= vadFrame {
            let frame = pending[offset..<(offset + vadFrame)]
            offset += vadFrame
            let voiced = det.isVoice(frame)
            let tMs = Double(framesDone) * fm
            framesDone += 1
            if !inSpeech {
                pre.append(contentsOf: frame)
                let keep = padSamples + vadFrame * cfg.startFrames
                if pre.count > keep { pre.removeFirst(pre.count - keep) }
                voicedRun = voiced ? voicedRun + 1 : 0
                if voicedRun >= cfg.startFrames {
                    inSpeech = true
                    silenceMs = 0
                    seg = pre
                    pre = []
                    let preMs = Double(seg.count) * 1000 / Double(vadSampleRate)
                    segStartMs = Swift.max(0, tMs + fm - preMs)
                    lastGap = nil
                    gapRun = 0
                    out.append(.start)
                }
                continue
            }
            seg.append(contentsOf: frame)
            if voiced {
                silenceMs = 0
                gapRun = 0
            } else {
                silenceMs += fm
                gapRun += 1
                if gapRun == 3 { lastGap = seg.count - vadFrame * 3 / 2 }
            }
            let segMs = Double(seg.count) * 1000 / Double(vadSampleRate)
            if silenceMs >= cfg.endSilenceMs {
                let trailing = Int(silenceMs * Double(vadSampleRate) / 1000)
                let cut = Swift.min(seg.count, Swift.max(0, seg.count - trailing) + padSamples)
                emit(Array(seg[0..<cut]), &out)
                inSpeech = false
                voicedRun = 0
                seg = []
                pre = []
                out.append(.end)
            } else if segMs >= cfg.maxSegmentMs {
                let minCut = Int(cfg.minSegmentMs * Double(vadSampleRate) / 1000)
                let cut = (lastGap ?? 0) > minCut ? lastGap! : seg.count
                let rest = Array(seg[cut...])
                emit(Array(seg[0..<cut]), &out)
                seg = rest
                segStartMs += Double(cut) * 1000 / Double(vadSampleRate)
                lastGap = nil
                gapRun = 0
            }
        }
        pending.removeFirst(offset)
        return out
    }

    private func emit(_ samples: [Int16], _ out: inout [VadEvent]) {
        let dur = Double(samples.count) * 1000 / Double(vadSampleRate)
        if dur >= cfg.minSegmentMs { out.append(.segment(startMs: Int(segStartMs.rounded()), endMs: Int((segStartMs + dur).rounded()), samples: samples)) }
    }

    mutating func flush() -> [VadEvent] {
        var out: [VadEvent] = []
        if inSpeech {
            emit(seg, &out)
            seg = []
            inSpeech = false
            out.append(.end)
        }
        pending = []
        return out
    }

    /// 話の途中でも区間を閉じ、決まりを変えて数え続ける。前の音は次の区間の余白にも入れない
    mutating func cut(_ next: VadConfig) -> [VadEvent] {
        let rest = pending // 1 こまに満たない分。捨てると録音の時刻がずれる
        let out = flush()
        pending = rest
        pre = []
        voicedRun = 0
        cfg = next
        return out
    }
}

/// 16kHz モノラル 16bit の WAV
func encodeWav(_ samples: [Int16]) -> Data {
    var d = Data(capacity: 44 + samples.count * 2)
    func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
    func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
    d.append(Data("RIFF".utf8)); u32(UInt32(36 + samples.count * 2)); d.append(Data("WAVE".utf8))
    d.append(Data("fmt ".utf8)); u32(16); u16(1); u16(1); u32(UInt32(vadSampleRate)); u32(UInt32(vadSampleRate * 2)); u16(2); u16(16)
    d.append(Data("data".utf8)); u32(UInt32(samples.count * 2))
    samples.withUnsafeBufferPointer { p in
        p.withMemoryRebound(to: UInt8.self) { d.append(contentsOf: UnsafeBufferPointer(start: $0.baseAddress, count: samples.count * 2)) }
    }
    return d
}
