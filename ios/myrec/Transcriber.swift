import Foundation
import Speech

/// 文字起こしのエンジン。文書に書く名前は Mac アプリ・ブラウザ版と同じ（端末内蔵は "mac"、OpenAI は "openai"）
enum EngineKind: String, CaseIterable, Identifiable {
    case device = "mac"
    case server = "openai"
    var id: String { rawValue }
    var label: String { self == .device ? "iPhone 内蔵" : "OpenAI" }
}

struct TranscribeError: LocalizedError {
    var message: String
    /// true：設定を直すまで何度やっても同じ（キーがない・許可がない）
    var fatal: Bool
    var errorDescription: String? { message }
}

enum Transcriber {
    /// 1 つの区間を、選んだ方法で文字にする
    static func text(_ samples: [Int16], kind: EngineKind, api: API?, language: String, hints: [String]) async throws -> String {
        let wav = encodeWav(samples)
        if kind == .device {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("seg-\(UUID().uuidString).wav")
            try wav.write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            return try await onDevice(wav: url, locale: language, hints: hints)
        }
        guard let api else { throw TranscribeError(message: "ログインしてください", fatal: true) }
        return try await server(api: api, wav: wav, language: language)
    }

    static func requestSpeechPermission() async -> Bool {
        await withCheckedContinuation { c in SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) } }
    }

    /// この言語を端末の中だけで認識できるか
    static func supportsOnDevice(_ locale: String) -> Bool {
        SFSpeechRecognizer(locale: Locale(identifier: locale))?.supportsOnDeviceRecognition ?? false
    }

    /// iPhone 内蔵（音声を外に送らない）。この言語が端末内で使えなければ、送らずに断る
    static func onDevice(wav: URL, locale: String, hints: [String] = []) async throws -> String {
        guard let rec = SFSpeechRecognizer(locale: Locale(identifier: locale)), rec.isAvailable else {
            throw TranscribeError(message: "iPhone 内蔵の音声認識が使えません。設定で OpenAI を選んでください", fatal: true)
        }
        guard rec.supportsOnDeviceRecognition else {
            throw TranscribeError(message: "この iPhone は、端末内の音声認識（\(locale)）に対応していません。設定で OpenAI を選んでください", fatal: true)
        }
        let req = SFSpeechURLRecognitionRequest(url: wav)
        req.requiresOnDeviceRecognition = true
        req.shouldReportPartialResults = false
        req.addsPunctuation = true
        // 単語登録（社名・人名など）を認識のヒントにする
        if !hints.isEmpty { req.contextualStrings = hints }
        return try await withCheckedThrowingContinuation { cont in
            var done = false
            rec.recognitionTask(with: req) { result, error in
                if done { return }
                if let result, result.isFinal {
                    done = true
                    cont.resume(returning: result.bestTranscription.formattedString)
                } else if let error {
                    done = true
                    let e = error as NSError
                    // 声がなかった（1110）・聞き取れなかった（203）は、空の結果として扱う
                    if e.domain == "kAFAssistantErrorDomain", [1110, 203, 1101].contains(e.code) { cont.resume(returning: "") }
                    else { cont.resume(throwing: TranscribeError(message: "文字にできませんでした（\(e.localizedDescription)）", fatal: false)) }
                }
            }
        }
    }

    /// サーバー経由の OpenAI（キーはサーバーにある）。混雑（503）は間隔をあけて送り直す
    static func server(api: API, wav: Data, language: String) async throws -> String {
        let lang = String(language.prefix(2))
        var lastMessage = "サーバーにつながりません"
        for attempt in 0..<4 {
            do {
                let r = try await api.send("POST", "/v1/transcribe?language=\(lang)", data: wav, contentType: "audio/wav", timeout: 60)
                return r["text"].string ?? ""
            } catch let e as APIError {
                lastMessage = e.message
                if e.status == 502 || e.status == 401 || e.status == 403 || e.status == 413 || e.code == "openai_not_configured" {
                    throw TranscribeError(message: e.message, fatal: true)
                }
            }
            try await Task.sleep(nanoseconds: UInt64(2 << attempt) * 1_000_000_000)
        }
        throw TranscribeError(message: lastMessage, fatal: false)
    }
}
