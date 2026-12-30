// Mac 内蔵の音声認識：legacy = SFSpeechRecognizer（端末内）、analyzer = SpeechAnalyzer + SpeechTranscriber（macOS 26+）
import Foundation
@preconcurrency import Speech
import AVFoundation

struct TranscribeResult { let text: String; let engine: String; let seconds: Double }

enum SpeechEngines {
    // ---- 可否 ----
    static var analyzerAvailable: Bool {
        if #available(macOS 26.0, *) { return SpeechTranscriber.isAvailable }
        return false
    }
    static func legacyAvailable(_ locale: String = "ja-JP") -> Bool {
        guard let r = SFSpeechRecognizer(locale: Locale(identifier: locale)) else { return false }
        return r.supportsOnDeviceRecognition
    }

    // ---- 振り分け ----
    static func transcribe(path: String, locale: String, engine: String, hints: [String] = []) async throws -> TranscribeResult {
        guard FileManager.default.isReadableFile(atPath: path) else { throw HelperError.fatal("file not readable: \(path)") }
        let url = URL(fileURLWithPath: path)
        switch engine {
        case "legacy":
            return try await legacy(url, locale, hints)
        case "analyzer":
            guard #available(macOS 26.0, *) else { throw HelperError.fatal("analyzer requires macOS 26") }
            return try await analyzer(url, locale, hints)
        case "auto":
            if #available(macOS 26.0, *), SpeechTranscriber.isAvailable {
                return try await analyzer(url, locale, hints)
            }
            return try await legacy(url, locale, hints)
        default:
            throw HelperError.fatal("unknown engine: \(engine)")
        }
    }

    // ---- legacy ----
    static func legacyAuthorization(request: Bool) async -> SFSpeechRecognizerAuthorizationStatus {
        let s = SFSpeechRecognizer.authorizationStatus()
        guard s == .notDetermined, request else { return s }
        return await withCheckedContinuation { c in SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0) } }
    }

    private static let legacyQueue: OperationQueue = { let q = OperationQueue(); q.name = "jp.myrec.helper.legacy"; return q }()

    static func legacy(_ url: URL, _ locale: String, _ hints: [String] = []) async throws -> TranscribeResult {
        let t0 = Date()
        switch await legacyAuthorization(request: true) {
        case .authorized: break
        case .restricted: throw HelperError.fatal("speech recognition restricted")
        default: throw HelperError.fatal("speech recognition not authorized")
        }
        guard let rec = SFSpeechRecognizer(locale: Locale(identifier: locale)) else { throw HelperError.fatal("locale not supported: \(locale)") }
        guard rec.supportsOnDeviceRecognition else { throw HelperError.fatal("on-device recognition not supported for \(locale)") }
        guard rec.isAvailable else { throw HelperError.retryable("speech recognizer currently unavailable") }
        rec.queue = legacyQueue

        let req = SFSpeechURLRecognitionRequest(url: url)
        req.requiresOnDeviceRecognition = true
        req.addsPunctuation = true
        req.shouldReportPartialResults = false
        // 単語登録（社名・人名など）を認識のヒントにする
        if !hints.isEmpty { req.contextualStrings = hints }

        final class Once: @unchecked Sendable {
            private let lock = NSLock(); private var done = false
            func claim() -> Bool { lock.lock(); defer { lock.unlock() }; if done { return false }; done = true; return true }
        }
        let once = Once()
        let text: String = try await withCheckedThrowingContinuation { c in
            var task: SFSpeechRecognitionTask?
            task = rec.recognitionTask(with: req) { r, e in
                if let r, r.isFinal {
                    if once.claim() { c.resume(returning: r.bestTranscription.formattedString) }
                } else if let e = e as NSError? {
                    guard once.claim() else { return }
                    // 「音声が検出されなかった」は空文字の成功として扱う
                    if e.domain == "kAFAssistantErrorDomain" && (e.code == 1110 || e.code == 1107) { c.resume(returning: ""); return }
                    c.resume(throwing: HelperError.retryable("recognition failed: \(e.domain) \(e.code) \(e.localizedDescription)"))
                }
            }
            let tk = task
            DispatchQueue.global().asyncAfter(deadline: .now() + 120) {
                if once.claim() { tk?.cancel(); c.resume(throwing: HelperError.retryable("recognition timed out")) }
            }
        }
        return TranscribeResult(text: text, engine: "legacy", seconds: Date().timeIntervalSince(t0))
    }

    // ---- analyzer ----
    @available(macOS 26.0, *)
    static func analyzer(_ url: URL, _ localeID: String, _ hints: [String] = []) async throws -> TranscribeResult {
        let t0 = Date()
        guard SpeechTranscriber.isAvailable else { throw HelperError.fatal("SpeechTranscriber not available on this device") }
        let loc = try await AnalyzerAssets.shared.prepare(localeID)
        let file: AVAudioFile
        do { file = try AVAudioFile(forReading: url) } catch { throw HelperError.fatal("cannot read audio file: \(error.localizedDescription)") }
        do {
            let transcriber = SpeechTranscriber(locale: loc, preset: .transcription)
            let analyzer = SpeechAnalyzer(modules: [transcriber])
            if !hints.isEmpty {
                // 単語登録を認識のヒントにする（効かない機種でも、失敗にはしない）
                let ctx = AnalysisContext()
                ctx.contextualStrings[.general] = hints
                try? await analyzer.setContext(ctx)
            }
            let collector = Task { () -> String in
                var s = ""
                for try await r in transcriber.results where r.isFinal { s += String(r.text.characters) }
                return s
            }
            if let last = try await analyzer.analyzeSequence(from: file) {
                try await analyzer.finalizeAndFinish(through: last)
            } else {
                await analyzer.cancelAndFinishNow()
            }
            let text = try await collector.value
            return TranscribeResult(text: text, engine: "analyzer", seconds: Date().timeIntervalSince(t0))
        } catch let e as HelperError {
            throw e
        } catch {
            throw HelperError.retryable("analyzer failed: \(error.localizedDescription)")
        }
    }

    // 通常認識の auto と同じエンジンで、表示を始める前に両言語を用意する。
    static func prepareCaptionLanguages() async throws {
        for locale in ["ja-JP", "en-US"] {
            if #available(macOS 26.0, *), SpeechTranscriber.isAvailable {
                _ = try await AnalyzerAssets.shared.prepare(locale)
            } else {
                let health = await legacyHealth(locale)
                guard health["ok"] as? Bool == true else { throw HelperError.fatal("locale unavailable: " + locale) }
            }
        }
    }

    // ---- engine_health ----
    static func health(locale: String) async -> [String: Any] {
        var out: [String: Any] = [:]
        if #available(macOS 26.0, *) {
            out["analyzer"] = await analyzerHealth(locale)
        } else {
            out["analyzer"] = ["ok": false, "reason": "requires macOS 26"]
        }
        out["legacy"] = await legacyHealth(locale)
        return out
    }

    @available(macOS 26.0, *)
    private static func analyzerHealth(_ localeID: String) async -> [String: Any] {
        guard SpeechTranscriber.isAvailable else { return ["ok": false, "reason": "not available on this device"] }
        guard let loc = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: localeID)) else {
            return ["ok": false, "reason": "locale not supported"]
        }
        let t = SpeechTranscriber(locale: loc, preset: .transcription)
        switch await AssetInventory.status(forModules: [t]) {
        case .installed: return ["ok": true, "assets": "installed"]
        case .downloading: return ["ok": true, "assets": "downloading"]
        case .supported: return ["ok": true, "assets": "not_installed"]   // 初回の transcribe でダウンロードする
        case .unsupported: return ["ok": false, "reason": "locale not supported"]
        @unknown default: return ["ok": false, "reason": "unknown asset status"]
        }
    }

    private static func legacyHealth(_ localeID: String) async -> [String: Any] {
        guard let r = SFSpeechRecognizer(locale: Locale(identifier: localeID)) else { return ["ok": false, "reason": "locale not supported"] }
        guard r.supportsOnDeviceRecognition else { return ["ok": false, "reason": "on-device recognition not supported"] }
        switch await legacyAuthorization(request: true) {
        case .authorized: break
        case .restricted: return ["ok": false, "reason": "restricted"]
        default: return ["ok": false, "reason": "not authorized"]
        }
        guard r.isAvailable else { return ["ok": false, "reason": "recognizer unavailable"] }
        return ["ok": true]
    }
}

/// 言語ごとの音声モデルの準備（ダウンロード）を1回だけ行う
@available(macOS 26.0, *)
actor AnalyzerAssets {
    static let shared = AnalyzerAssets()
    private var tasks: [String: Task<Locale, Error>] = [:]

    func prepare(_ id: String) async throws -> Locale {
        if let t = tasks[id] { return try await t.value }
        let t = Task { try await AnalyzerAssets.load(id) }
        tasks[id] = t
        do { return try await t.value } catch { tasks[id] = nil; throw error }
    }

    private static func load(_ id: String) async throws -> Locale {
        guard let loc = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: id)) else {
            throw HelperError.fatal("locale not supported by SpeechTranscriber: \(id)")
        }
        let t = SpeechTranscriber(locale: loc, preset: .transcription)
        do {
            if let req = try await AssetInventory.assetInstallationRequest(supporting: [t]) {
                logEvent("info", "downloading speech assets for \(loc.identifier)")
                try await req.downloadAndInstall()
                logEvent("info", "speech assets installed for \(loc.identifier)")
            }
        } catch {
            throw HelperError.retryable("speech asset install failed: \(error.localizedDescription)")
        }
        return loc
    }
}
