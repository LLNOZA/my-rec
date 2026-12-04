// Core Audio の小道具：プロセス一覧、機器一覧、時刻変換
import Foundation
import CoreAudio
import AudioToolbox

func caAddr(_ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

private func objectIDs(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> [AudioObjectID] {
    var a = caAddr(sel); var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(obj, &a, 0, nil, &size) == noErr, size > 0 else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &ids) == noErr else { return [] }
    return Array(ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
}

func caString(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> String {
    var a = caAddr(sel, scope); var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size); var v: Unmanaged<CFString>? = nil
    guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v) == noErr, let s = v else { return "" }
    return s.takeRetainedValue() as String
}

func caU32(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> UInt32 {
    var a = caAddr(sel); var size = UInt32(4); var v: UInt32 = 0
    _ = AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v); return v
}

let systemObject = AudioObjectID(kAudioObjectSystemObject)

// ---- プロセス ----
struct AudioProcess { let id: AudioObjectID; let pid: pid_t; let bundleID: String }

func audioProcesses() -> [AudioProcess] {
    objectIDs(systemObject, kAudioHardwarePropertyProcessObjectList).map { o in
        var a = caAddr(kAudioProcessPropertyPID); var size = UInt32(MemoryLayout<pid_t>.size); var p: pid_t = -1
        _ = AudioObjectGetPropertyData(o, &a, 0, nil, &size, &p)
        return AudioProcess(id: o, pid: p, bundleID: caString(o, kAudioProcessPropertyBundleID))
    }
}

/// そのプロセスが今、音を出しているか（kAudioProcessPropertyIsRunningOutput）
func processIsRunningOutput(_ id: AudioObjectID) -> Bool { caU32(id, kAudioProcessPropertyIsRunningOutput) != 0 }

func matchingProcesses(_ prefixes: [String]) -> [AudioProcess] {
    let me = getpid()
    return audioProcesses().filter { p in p.pid != me && !p.bundleID.isEmpty && prefixes.contains { !$0.isEmpty && p.bundleID.hasPrefix($0) } }
}

// ---- 機器 ----
func defaultDevice(_ sel: AudioObjectPropertySelector) -> AudioDeviceID {
    var a = caAddr(sel); var dev = AudioDeviceID(0); var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    _ = AudioObjectGetPropertyData(systemObject, &a, 0, nil, &size, &dev); return dev
}
func defaultInputDevice() -> AudioDeviceID { defaultDevice(kAudioHardwarePropertyDefaultInputDevice) }
func defaultOutputUID() -> String {
    let d = defaultDevice(kAudioHardwarePropertyDefaultSystemOutputDevice)
    return d == 0 ? "" : caString(d, kAudioDevicePropertyDeviceUID)
}
/// 既定の出力機器の名前と標本化周波数（Bluetooth が通話用の音質に切り替わると周波数が変わる）
func defaultOutputInfo() -> (name: String, rate: Double) {
    let d = defaultDevice(kAudioHardwarePropertyDefaultSystemOutputDevice)
    guard d != 0 else { return ("", 0) }
    var a = caAddr(kAudioDevicePropertyNominalSampleRate); var size = UInt32(MemoryLayout<Float64>.size); var r: Float64 = 0
    _ = AudioObjectGetPropertyData(d, &a, 0, nil, &size, &r)
    return (caString(d, kAudioObjectPropertyName), r)
}
func nominalSampleRate(_ d: AudioObjectID) -> Double {
    var a = caAddr(kAudioDevicePropertyNominalSampleRate); var size = UInt32(MemoryLayout<Float64>.size); var r: Float64 = 0
    _ = AudioObjectGetPropertyData(d, &a, 0, nil, &size, &r)
    return r
}
/// 機器の入力の最初の流れの形式（集約機器ではタップがここに出る）
func inputStreamFormat(_ d: AudioObjectID) -> AudioStreamBasicDescription? {
    var a = caAddr(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput); var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(d, &a, 0, nil, &size) == noErr, size >= UInt32(MemoryLayout<AudioObjectID>.size) else { return nil }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(d, &a, 0, nil, &size, &ids) == noErr, let sid = ids.first else { return nil }
    var fa = caAddr(kAudioStreamPropertyVirtualFormat); var asbd = AudioStreamBasicDescription()
    var sz = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    guard AudioObjectGetPropertyData(sid, &fa, 0, nil, &sz, &asbd) == noErr else { return nil }
    return asbd
}
func audioDeviceCount() -> Int { objectIDs(systemObject, kAudioHardwarePropertyDevices).count }
func audioDeviceNames() -> [String] {
    objectIDs(systemObject, kAudioHardwarePropertyDevices).map(deviceName).filter { !$0.hasPrefix("myrec-") && !$0.hasPrefix("CADefaultDeviceAggregate") }
}

func deviceName(_ d: AudioDeviceID) -> String { caString(d, kAudioObjectPropertyName) }
func deviceUID(_ d: AudioDeviceID) -> String { caString(d, kAudioDevicePropertyDeviceUID) }

func inputChannelCount(_ d: AudioDeviceID) -> Int {
    var a = caAddr(kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeInput); var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(d, &a, 0, nil, &size) == noErr, size > 0 else { return 0 }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: 16)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(d, &a, 0, nil, &size, raw) == noErr else { return 0 }
    let abl = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return abl.reduce(0) { $0 + Int($1.mNumberChannels) }
}

struct InputDevice { let id: AudioDeviceID; let uid: String; let name: String }

func inputDevices() -> [InputDevice] {
    objectIDs(systemObject, kAudioHardwarePropertyDevices).compactMap { d in
        guard inputChannelCount(d) > 0 else { return nil }
        let uid = deviceUID(d), name = deviceName(d)
        // 声の処理（VP）が内部で作る集約機器や、自分の集約機器は除く
        if uid.hasPrefix("CADefaultDeviceAggregate") || name.hasPrefix("CADefaultDeviceAggregate") || name.hasPrefix("myrec-") { return nil }
        return InputDevice(id: d, uid: uid, name: name)
    }
}

func inputDevice(uid: String) -> InputDevice? { inputDevices().first { $0.uid == uid } }

// ---- 時刻（CLOCK_UPTIME_RAW の ns）----
private let timebase: mach_timebase_info_data_t = { var t = mach_timebase_info_data_t(); mach_timebase_info(&t); return t }()
func hostTimeToNs(_ h: UInt64) -> UInt64 {
    let n = UInt64(timebase.numer), d = UInt64(timebase.denom)
    return h / d * n + (h % d) * n / d
}
func nowNs() -> UInt64 { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) }
