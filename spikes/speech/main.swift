// myrec 試作：Mac 内蔵の音声認識（従来 SFSpeechRecognizer / 新 SpeechAnalyzer）
// 使い方: SpeechSpike.app を open で起動し、--args <mode> <out.json> <wav...>
//   mode: legacy | analyzer | legacy-concurrent | analyzer-concurrent
import Foundation
import Speech
import AVFoundation

let locale = Locale(identifier: "ja-JP")

struct Result: Codable { let file: String; let engine: String; let text: String; let seconds: Double; let error: String? }

func log(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }

func authorizeLegacy() async -> SFSpeechRecognizerAuthorizationStatus {
    await withCheckedContinuation { c in SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0) } }
}

func legacy(_ url: URL) async -> Result {
    let t0 = Date()
    guard let rec = SFSpeechRecognizer(locale: locale) else {
        return Result(file: url.lastPathComponent, engine: "legacy", text: "", seconds: 0, error: "recognizer nil")
    }
    if !rec.supportsOnDeviceRecognition {
        return Result(file: url.lastPathComponent, engine: "legacy", text: "", seconds: 0, error: "on-device not supported")
    }
    let req = SFSpeechURLRecognitionRequest(url: url)
    req.requiresOnDeviceRecognition = true
    req.addsPunctuation = true
    req.shouldReportPartialResults = false
    return await withCheckedContinuation { c in
        var done = false
        var task: SFSpeechRecognitionTask?
        task = rec.recognitionTask(with: req) { r, e in
            if done { return }
            if let e = e {
                done = true
                c.resume(returning: Result(file: url.lastPathComponent, engine: "legacy", text: "", seconds: Date().timeIntervalSince(t0), error: "\(e)"))
            } else if let r = r, r.isFinal {
                done = true
                c.resume(returning: Result(file: url.lastPathComponent, engine: "legacy", text: r.bestTranscription.formattedString, seconds: Date().timeIntervalSince(t0), error: nil))
            }
        }
        _ = task
    }
}

@available(macOS 26.0, *)
func prepareAnalyzer() async throws -> Locale {
    guard let loc = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
        throw NSError(domain: "spike", code: 1, userInfo: [NSLocalizedDescriptionKey: "ja-JP not supported by SpeechTranscriber"])
    }
    let t = SpeechTranscriber(locale: loc, preset: .transcription)
    if let req = try await AssetInventory.assetInstallationRequest(supporting: [t]) {
        log("downloading speech assets for \(loc.identifier)…")
        try await req.downloadAndInstall()
        log("assets installed")
    }
    return loc
}

@available(macOS 26.0, *)
func analyzer(_ url: URL, _ loc: Locale) async -> Result {
    let t0 = Date()
    do {
        let transcriber = SpeechTranscriber(locale: loc, preset: .transcription)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let collector = Task { () -> String in
            var s = ""
            for try await r in transcriber.results where r.isFinal { s += String(r.text.characters) }
            return s
        }
        let file = try AVAudioFile(forReading: url)
        if let last = try await analyzer.analyzeSequence(from: file) {
            try await analyzer.finalizeAndFinish(through: last)
        } else {
            await analyzer.cancelAndFinishNow()
        }
        let text = try await collector.value
        return Result(file: url.lastPathComponent, engine: "analyzer", text: text, seconds: Date().timeIntervalSince(t0), error: nil)
    } catch {
        return Result(file: url.lastPathComponent, engine: "analyzer", text: "", seconds: Date().timeIntervalSince(t0), error: "\(error)")
    }
}

let args = Array(CommandLine.arguments.dropFirst())
guard args.count >= 3 else { log("usage: <mode> <out.json> <wav...>"); exit(2) }
let mode = args[0]
let outURL = URL(fileURLWithPath: args[1])
let files = args.dropFirst(2).map { URL(fileURLWithPath: $0) }
var results: [Result] = []
let wall = Date()

if mode.hasPrefix("legacy") {
    let st = await authorizeLegacy()
    log("speech auth status: \(st.rawValue)")
    if st != .authorized { log("not authorized"); exit(3) }
}

switch mode {
case "legacy":
    for f in files { results.append(await legacy(f)) }
case "legacy-concurrent":
    results = await withTaskGroup(of: Result.self) { g in
        for f in files { g.addTask { await legacy(f) } }
        var a: [Result] = []; for await r in g { a.append(r) }; return a
    }
case "analyzer", "analyzer-concurrent":
    if #available(macOS 26.0, *) {
        do {
            let loc = try await prepareAnalyzer()
            if mode == "analyzer" {
                for f in files { results.append(await analyzer(f, loc)) }
            } else {
                results = await withTaskGroup(of: Result.self) { g in
                    for f in files { g.addTask { await analyzer(f, loc) } }
                    var a: [Result] = []; for await r in g { a.append(r) }; return a
                }
            }
        } catch { log("prepare failed: \(error)"); results.append(Result(file: "-", engine: "analyzer", text: "", seconds: 0, error: "\(error)")) }
    } else { log("needs macOS 26") }
default:
    log("unknown mode"); exit(2)
}

struct Out: Codable { let mode: String; let wallSeconds: Double; let results: [Result] }
let enc = JSONEncoder(); enc.outputFormatting = [.prettyPrinted, .withoutEscapingSlashes]
try enc.encode(Out(mode: mode, wallSeconds: Date().timeIntervalSince(wall), results: results)).write(to: outURL)
log("wrote \(outURL.path)")
exit(0)
