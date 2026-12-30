// 自分のマイク：AVAudioEngine の入力（エコー除去＝Voice Processing は任意）
import Foundation
import AVFoundation
import CoreAudio
import AudioToolbox

func micAuthorized() -> (Bool, String) {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return (true, "")
    case .denied: return (false, "microphone not authorized")
    case .restricted: return (false, "microphone access restricted")
    case .notDetermined:
        // 許可ダイアログを出して待つ
        let sem = DispatchSemaphore(value: 0); var granted = false
        AVCaptureDevice.requestAccess(for: .audio) { g in granted = g; sem.signal() }
        sem.wait()
        return granted ? (true, "") : (false, "microphone not authorized")
    @unknown default: return (false, "microphone authorization unknown")
    }
}

final class MicTrack {
    private let q = DispatchQueue(label: "jp.myrec.helper.mic")
    private var engine: AVAudioEngine?
    private var observer: NSObjectProtocol?
    private var active = false
    private var deviceUID: String?
    private var voiceProcessing = true
    private var restartTimes: [Date] = []
    private var generation = 0
    private var chunker: PCMChunker?
    private var vpRetried = false

    func start(deviceUID: String?, voiceProcessing: Bool) {
        q.sync {
            stopLocked(emit: false)
            self.deviceUID = deviceUID; self.voiceProcessing = voiceProcessing
            restartTimes = []
            vpRetried = false
            let (ok, why) = micAuthorized()
            guard ok else { sendTrackState("mic", "failed", why); return }
            active = true
            do { let name = try startEngineLocked(); sendTrackState("mic", "running", name) }
            catch { teardownLocked(); active = false; sendTrackState("mic", "failed", "\(error)") }
        }
    }

    var isRunning: Bool { q.sync { active && engine?.isRunning == true } }

    func stop() { q.sync { stopLocked(emit: true) } }

    private func stopLocked(emit: Bool) {
        guard active else { return }
        teardownLocked()
        active = false
        if emit { sendTrackState("mic", "stopped", nil) }
    }

    private func teardownLocked() {
        if let o = observer { NotificationCenter.default.removeObserver(o); observer = nil }
        if let e = engine { e.stop(); e.inputNode.removeTap(onBus: 0) }
        engine = nil
        generation += 1
    }

    /// 戻り値は使っている機器の名前
    private func startEngineLocked() throws -> String {
        let e = AVAudioEngine()
        let input = e.inputNode
        var name = deviceName(defaultInputDevice())

        if let uid = deviceUID {
            if let dev = inputDevice(uid: uid), let au = input.audioUnit {
                var id = dev.id
                let st = AudioUnitSetProperty(au, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &id, UInt32(MemoryLayout<AudioDeviceID>.size))
                if st == noErr { name = dev.name }
                else { logEvent("warn", "mic: could not select device \(uid) (OSStatus \(st)); using default") }
            } else {
                logEvent("warn", "mic: device \(uid) not found; using default input")
            }
        }
        if voiceProcessing {
            do { try input.setVoiceProcessingEnabled(true) }
            catch { logEvent("warn", "mic: voice processing unavailable (\(error.localizedDescription)); continuing without it") }
        }
        let fmt = input.outputFormat(forBus: 0)
        guard fmt.sampleRate > 0, fmt.channelCount > 0 else { throw HelperError.fatal("no usable input device") }
        stderrLog("mic format: \(fmt) vp=\(input.isVoiceProcessingEnabled)")

        let chunker = PCMChunker(track: "mic")
        self.chunker = chunker
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(fmt.sampleRate / 10), format: fmt) { buf, when in
            let ns = when.isHostTimeValid ? hostTimeToNs(when.hostTime) : nowNs()
            chunker.push(buf, hostNs: ns)
        }
        e.prepare()
        do { try e.start() } catch {
            input.removeTap(onBus: 0)
            throw HelperError.retryable("AVAudioEngine start failed: \(error.localizedDescription)")
        }
        engine = e
        let gen = generation
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: e, queue: nil) { [weak self] _ in
            self?.q.async { self?.restartLocked(gen: gen) }
        }
        // エコー除去で無音になる Mac がある。録り始めの3秒が完全な0なら、エコー除去を切って録り直す
        if input.isVoiceProcessingEnabled && !vpRetried {
            q.asyncAfter(deadline: .now() + 3) { [weak self] in self?.checkVoiceProcessingSilence(gen: gen) }
        }
        return name
    }

    private func checkVoiceProcessingSilence(gen: Int) {
        guard active, gen == generation, let c = chunker, c.chunksEmitted >= 10, c.peakAbs == 0 else { return }
        turnOffVoiceProcessingLocked(reason: "mic_silent")
    }

    /// エコー除去が動いているか
    var voiceProcessingActive: Bool { q.sync { active && (engine?.inputNode.isVoiceProcessingEnabled ?? false) } }

    /// エコー除去を切ってマイクを録り直す。戻り値：切ったら true
    @discardableResult
    func turnOffVoiceProcessing(reason: String) -> Bool {
        q.sync {
            guard active, engine?.inputNode.isVoiceProcessingEnabled ?? false else { return false }
            turnOffVoiceProcessingLocked(reason: reason)
            return true
        }
    }

    private func turnOffVoiceProcessingLocked(reason: String) {
        vpRetried = true
        voiceProcessing = false
        logEvent("warn", "mic: turning voice processing off (\(reason)); restarting input without it")
        teardownLocked()
        do {
            let name = try startEngineLocked()
            sendTrackState("mic", "running", name)
            Out.emit(["t": "mic_voice_processing_off", "reason": reason])
        } catch { active = false; teardownLocked(); sendTrackState("mic", "failed", "\(error)") }
    }

    /// 機器の抜き差しなどで構成が変わったら作り直す（機器が消えたら既定のマイクに切り替わる）
    private func restartLocked(gen: Int) {
        guard active, gen == generation else { return }
        let now = Date()
        restartTimes = restartTimes.filter { now.timeIntervalSince($0) < 10 } + [now]
        logEvent("info", "mic: audio configuration changed; restarting input")
        teardownLocked()
        if restartTimes.count > 5 {
            active = false
            sendTrackState("mic", "failed", "input keeps changing; gave up restarting")
            return
        }
        do { let name = try startEngineLocked(); sendTrackState("mic", "running", name) }
        catch { active = false; teardownLocked(); sendTrackState("mic", "failed", "\(error)") }
    }
}
