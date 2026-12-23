// 合成 PCM を録音と同じ変換・分割に通す。機器の操作、マイク権限、実時間の待機は不要。
import AVFoundation

@main
struct BrowserSilenceTests {
    static func main() {
        let normal = ["Mac", "Shokz"]
        precondition(externalDeviceNames(["Shokz", "", "myrec-tap-agg", "Mac", "CADefaultDeviceAggregate-1"]) == normal)
        precondition(externalDeviceNames(["Mac"]) != normal)

        var watch = BrowserSilenceWatch()
        var pcm = PCMChunker(track: "browser")
        let fmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
        let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 1600)!
        buf.frameLength = buf.frameCapacity
        func feed(_ count: Int, _ sample: Int16) {
            buf.int16ChannelData![0].update(repeating: sample, count: 1600)
            for _ in 0..<count {
                pcm.push(buf, hostNs: UInt64(pcm.chunksEmitted) * 100_000_000)
            }
        }
        func check(_ expected: BrowserSilenceWatch.Action? = nil, playing: Bool = true, line: UInt = #line) {
            let action = watch.observe(chunks: pcm.chunksEmitted, hasSignal: pcm.browserSignal.confirmed, playing: playing)
            precondition(action == expected, "line \(line): \(String(describing: action))")
            if let event = action?.event {
                precondition(event["reason"] as? String == "silent_after_change")
                precondition(event["t"] as? String == "browser_audio")
                precondition(event["ok"] as? Bool == (expected != .warn))
            } else { precondition(expected == nil || expected == .retry) }
        }
        func replace(change: Bool = false) {
            pcm = PCMChunker(track: "browser")
            if change { watch.routeChanged() } else { watch.tapReplaced() }
        }

        // 変更前の無言、変更後に普通に会話できた後の無言は監視しない。
        check(); feed(140, 0); check()
        feed(10, 1024); check()
        replace(change: true)
        feed(14, 128); check()
        precondition(!watch.checking)
        feed(150, 0); check()

        // 既存の音、切替直後の残音、ピーク17、クリックの後に完全無音が続く。
        replace(change: true)
        feed(10, 2000); feed(10, 17); check()
        feed(1, 32000); feed(19, 17); check()
        for _ in 0..<4 { feed(20, 0); check() }
        feed(20, 0); check(.retry)
        replace()
        check()
        for _ in 0..<5 { feed(20, 0); check() }
        feed(20, 0); check(.warn)
        // フレーム量が正常でも、信号がなければ警告を消さず、再試行も繰り返さない。
        for n in 1...1020 {
            precondition(watch.observe(chunks: 120 + n * 20, hasSignal: false, playing: true) == nil)
        }
        replace()
        check(); feed(150, 0); check()
        feed(2, .min); check()
        feed(1, .min); check(.resumed)
        check()
        precondition(watch.stop() == nil)

        // 出力なしと無発言の短い間を足し合わせない。再試行で直ったら警告なし。
        replace(change: true)
        check(); feed(100, 0); check()
        feed(150, 0); check(playing: false)
        feed(20, 0); check()
        feed(100, 0); check()
        feed(20, 0); check(.retry)
        replace()
        feed(14, 1000); check()
        precondition(!watch.checking)

        // 機器変更が続いた場合も最後の変更から判定。警告時の変更では復帰を通知しない。
        for _ in 0..<3 {
            replace(change: true); check(); feed(100, 0); check()
        }
        feed(20, 0); check(.retry)
        replace(); check(); feed(120, 0); check(.warn)
        replace(change: true); check(); check(playing: false)
        let stopped = watch.stop()
        precondition(stopped == .stopped && stopped?.event?["ok"] as? Bool == true)
        precondition(stopped?.event?["reason"] as? String == "silent_after_change")
        precondition(watch.stop() == nil && !watch.checking)
        Out.flush()
        stderrLog("PASS BrowserSilenceTests")
    }
}
