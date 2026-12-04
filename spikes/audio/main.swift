// myrec 試作：ブラウザだけの音（Core Audio プロセスタップ）と、エコー除去付きマイクを同時に録る
// 使い方: open -n -W AudioSpike.app --args <秒数> <vp 0|1> <出力フォルダ> [bundle-id 接頭辞]
import Foundation
import AVFoundation
import CoreAudio
import AudioToolbox

func log(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }

let args = Array(CommandLine.arguments.dropFirst())
let seconds = Double(args.count > 0 ? args[0] : "20") ?? 20
let useVP = (args.count > 1 ? args[1] : "1") == "1"
let outDir = URL(fileURLWithPath: args.count > 2 ? args[2] : FileManager.default.currentDirectoryPath)
let prefix = args.count > 3 ? args[3] : "com.google.Chrome"
try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
var report: [String: Any] = ["seconds": seconds, "voiceProcessing": useVP, "bundlePrefix": prefix]

func addr(_ sel: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}
func processObjects() -> [AudioObjectID] {
    var a = addr(kAudioHardwarePropertyProcessObjectList); var size: UInt32 = 0
    let sys = AudioObjectID(kAudioObjectSystemObject)
    guard AudioObjectGetPropertyDataSize(sys, &a, 0, nil, &size) == 0 else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(sys, &a, 0, nil, &size, &ids) == 0 else { return [] }
    return ids
}
func cfString(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String {
    var a = addr(sel); var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size); var v: Unmanaged<CFString>? = nil
    guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v) == 0, let s = v else { return "" }
    return s.takeRetainedValue() as String
}
func u32(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> UInt32 {
    var a = addr(sel); var size = UInt32(4); var v: UInt32 = 0
    AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v); return v
}
func pid(_ obj: AudioObjectID) -> pid_t {
    var a = addr(kAudioProcessPropertyPID); var size = UInt32(MemoryLayout<pid_t>.size); var v: pid_t = -1
    AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v); return v
}
func listProcs() -> [[String: Any]] {
    processObjects().map { o in ["id": o, "pid": pid(o), "bundle": cfString(o, kAudioProcessPropertyBundleID), "output": u32(o, kAudioProcessPropertyIsRunningOutput)] }
}

// ---- ブラウザのプロセスタップ ----
final class TapRecorder {
    var tapID = AudioObjectID(kAudioObjectUnknown)
    var aggID = AudioObjectID(kAudioObjectUnknown)
    var procID: AudioDeviceIOProcID?
    var file: AVAudioFile?
    var frames: Int64 = 0
    var peak: Float = 0
    let queue = DispatchQueue(label: "tap")

    func start(targets: [AudioObjectID], url: URL) throws {
        let desc = CATapDescription(stereoMixdownOfProcesses: targets)
        desc.uuid = UUID(); desc.name = "myrec-spike"; desc.isPrivate = true; desc.muteBehavior = .unmuted
        var st = AudioHardwareCreateProcessTap(desc, &tapID)
        guard st == 0 else { throw NSError(domain: "tap", code: Int(st), userInfo: [NSLocalizedDescriptionKey: "AudioHardwareCreateProcessTap \(st)"]) }

        var fa = addr(kAudioTapPropertyFormat); var asbd = AudioStreamBasicDescription(); var sz = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        st = AudioObjectGetPropertyData(tapID, &fa, 0, nil, &sz, &asbd)
        guard st == 0, let fmt = AVAudioFormat(streamDescription: &asbd) else { throw NSError(domain: "tap", code: Int(st), userInfo: [NSLocalizedDescriptionKey: "tap format \(st)"]) }
        log("tap format: \(fmt)")

        var oa = addr(kAudioHardwarePropertyDefaultSystemOutputDevice); var outDev = AudioObjectID(0); var osz = UInt32(4)
        AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &oa, 0, nil, &osz, &outDev)
        let outUID = cfString(outDev, kAudioDevicePropertyDeviceUID)
        let agg: [String: Any] = [
            kAudioAggregateDeviceNameKey: "myrec-spike-agg",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceMainSubDeviceKey: outUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID]],
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: desc.uuid.uuidString]],
        ]
        st = AudioHardwareCreateAggregateDevice(agg as CFDictionary, &aggID)
        guard st == 0 else { throw NSError(domain: "tap", code: Int(st), userInfo: [NSLocalizedDescriptionKey: "aggregate \(st)"]) }

        file = try AVAudioFile(forWriting: url, settings: fmt.settings, commonFormat: .pcmFormatFloat32, interleaved: fmt.isInterleaved)
        st = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, queue) { [weak self] _, inData, _, _, _ in
            guard let self, let buf = AVAudioPCMBuffer(pcmFormat: fmt, bufferListNoCopy: inData, deallocator: nil) else { return }
            try? self.file?.write(from: buf)
            self.frames += Int64(buf.frameLength)
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
            for b in abl { if let p = b.mData?.assumingMemoryBound(to: Float.self) { for i in 0..<Int(b.mDataByteSize / 4) { self.peak = max(self.peak, abs(p[i])) } } }
        }
        guard st == 0 else { throw NSError(domain: "tap", code: Int(st), userInfo: [NSLocalizedDescriptionKey: "ioproc \(st)"]) }
        st = AudioDeviceStart(aggID, procID)
        guard st == 0 else { throw NSError(domain: "tap", code: Int(st), userInfo: [NSLocalizedDescriptionKey: "start \(st)"]) }
    }
    func stop() {
        if let p = procID { AudioDeviceStop(aggID, p); AudioDeviceDestroyIOProcID(aggID, p) }
        if aggID != 0 { AudioHardwareDestroyAggregateDevice(aggID) }
        if tapID != 0 { AudioHardwareDestroyProcessTap(tapID) }
        file = nil
    }
}

// ---- マイク（エコー除去あり／なし）----
let engine = AVAudioEngine()
var micFile: AVAudioFile?
var micFrames: Int64 = 0

func startMic(url: URL) throws {
    let input = engine.inputNode
    if useVP { try input.setVoiceProcessingEnabled(true) }
    let fmt = input.outputFormat(forBus: 0)
    log("mic format: \(fmt) vp=\(input.isVoiceProcessingEnabled)")
    micFile = try AVAudioFile(forWriting: url, settings: fmt.settings, commonFormat: .pcmFormatFloat32, interleaved: fmt.isInterleaved)
    input.installTap(onBus: 0, bufferSize: 4096, format: fmt) { buf, _ in
        try? micFile?.write(from: buf); micFrames += Int64(buf.frameLength)
    }
    try engine.start()
}

// ---- 実行 ----
let micAuth = await AVCaptureDevice.requestAccess(for: .audio)
report["micAuthorized"] = micAuth
let before = listProcs()
let targets = before.filter { ($0["bundle"] as? String ?? "").hasPrefix(prefix) }
report["processesAtStart"] = before
report["targets"] = targets
log("targets: \(targets)")

let tap = TapRecorder()
do {
    if targets.isEmpty { throw NSError(domain: "tap", code: -1, userInfo: [NSLocalizedDescriptionKey: "no audio process with prefix \(prefix) (browser not running?)"]) }
    try tap.start(targets: targets.map { $0["id"] as! AudioObjectID }, url: outDir.appendingPathComponent("browser.caf"))
    report["tapStarted"] = true
} catch { report["tapError"] = "\(error)"; log("tap error: \(error)") }

do { if micAuth { try startMic(url: outDir.appendingPathComponent("mic.caf")) }; report["micStarted"] = micAuth }
catch { report["micError"] = "\(error)"; log("mic error: \(error)") }

try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))

engine.stop(); engine.inputNode.removeTap(onBus: 0); micFile = nil
tap.stop()
let after = listProcs()
report["processesAtEnd"] = after
report["newBrowserProcessesDuringRun"] = after.filter { a in (a["bundle"] as? String ?? "").hasPrefix(prefix) && !targets.contains { ($0["pid"] as? pid_t) == (a["pid"] as? pid_t) } }
report["browserFrames"] = tap.frames
report["browserPeak"] = tap.peak
report["micFrames"] = micFrames
let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
try data.write(to: outDir.appendingPathComponent("report.json"))
log("done: \(outDir.path)")
exit(0)
