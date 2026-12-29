import AVFoundation
import SwiftUI
import UniformTypeIdentifiers

/// 録音のファイルを 16kHz のモノラルに直しながら少しずつ読み、発言ごとに区切る（全部はメモリに載せない）
final class AudioFileReader: @unchecked Sendable {
    private let file: AVAudioFile
    private let conv: AVAudioConverter
    private let dst: AVAudioFormat
    private let inBuf: AVAudioPCMBuffer
    private var seg = Segmenter()
    private var ended = false
    private var finished = false

    init(_ url: URL) throws {
        file = try AVAudioFile(forReading: url)
        guard let d = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(vadSampleRate), channels: 1, interleaved: true),
              let c = AVAudioConverter(from: file.processingFormat, to: d),
              let b = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 32768), file.length > 0
        else { throw AppError(message: "この音声は読めませんでした") }
        c.downmix = true
        (dst, conv, inBuf) = (d, c, b)
    }

    var durationMs: Int { Int(Double(file.length) / file.processingFormat.sampleRate * 1000) }
    var progress: Double { min(1, Double(file.framePosition) / Double(max(1, file.length))) }

    /// 次の 20 秒ほどを読み、区切れた発言を返す（なければ空）。終わりなら nil
    func next() throws -> [Recorder.Segment]? {
        if finished { return nil }
        var evs: [VadEvent] = []
        var got = 0
        while got < vadSampleRate * 20 {
            guard let out = AVAudioPCMBuffer(pcmFormat: dst, frameCapacity: 16384) else { throw AppError(message: "メモリが足りません") }
            var err: NSError?
            let st = conv.convert(to: out, error: &err) { [self] _, status in
                if !ended, file.framePosition < file.length, (try? file.read(into: inBuf)) != nil, inBuf.frameLength > 0 {
                    status.pointee = .haveData
                    return inBuf
                }
                ended = true
                status.pointee = .endOfStream
                return nil
            }
            if st == .error { throw AppError(message: "この音声は途中で読めなくなりました（\(err?.localizedDescription ?? "")）") }
            let n = Int(out.frameLength)
            if n > 0, let p = out.int16ChannelData?[0] {
                evs += seg.push(Array(UnsafeBufferPointer(start: p, count: n)))
                got += n
            }
            if st == .endOfStream || (st == .inputRanDry && ended) {
                evs += seg.flush()
                finished = true
                break
            }
        }
        return evs.compactMap { e in
            guard case .segment(let a, let b, let s) = e else { return nil }
            return Recorder.Segment(startMs: a, endMs: b, samples: s)
        }
    }
}

/// 17.90 ほかの道具の録音・文字起こしを取り込む
struct ImportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var onDone: (String) -> Void
    @State private var picking = false
    @State private var audio: URL?
    @State private var fileName = ""
    @State private var text = ""
    @State private var parsed: ParsedTranscript?
    @State private var title = ""
    @State private var at = Date()
    @State private var me = ""
    @State private var progress: Double?
    @State private var job: Task<Void, Never>?
    @State private var error: String?

    private static let types: [UTType] = [.audio, .mpeg4Movie, .plainText] + ["srt", "vtt", "md"].compactMap { UTType(filenameExtension: $0) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Button { picking = true } label: { Label(fileName.isEmpty ? "ファイルを選ぶ" : fileName, systemImage: "folder") }
                    if audio == nil {
                        TextEditor(text: $text).frame(minHeight: 110).font(.footnote).accessibilityLabel("文字起こしを貼り付ける")
                            .overlay(alignment: .topLeading) {
                                if text.isEmpty { Text("または、文字起こしを貼り付ける").font(.footnote).foregroundStyle(.tertiary).padding(.top, 8).padding(.leading, 5).allowsHitTesting(false) }
                            }
                    }
                } footer: {
                    if let p = parsed, let last = p.lines.last {
                        Text("発言 \(p.lines.count)件 ・ 約\(max(1, last.endMs / 60_000))分" + (p.speakers.isEmpty ? "" : " ・ 話者 \(p.speakers.count)人") + (p.timed ? "" : "\n時刻が書かれていないので、話す速さから見当を付けた時刻になります。"))
                    } else if audio != nil {
                        Text("設定の「文字起こし」で選んでいる方法（\(model.engine.label)）で文字にします。話した人は分けられません。終わるまで、この画面を開いておいてください。")
                    } else {
                        Text("録音（m4a・mp3・wav）か、文字起こし（txt・md・srt・vtt）。Zoom や Teams の文字起こしも読めます。")
                    }
                }
                Section {
                    TextField("会議名", text: $title)
                    DatePicker("始まった日時", selection: $at)
                    if let p = parsed, !p.speakers.isEmpty {
                        Picker("自分は", selection: $me) {
                            Text("この中にいない").tag("")
                            ForEach(p.speakers, id: \.self) { Text($0).tag($0) }
                        }
                    }
                }
                if let progress {
                    Section { ProgressView(value: progress) { Text("文字にしています… \(Int(progress * 100))%").font(.footnote) } }
                }
                if let error { Section { Text(error).foregroundStyle(.red).font(.footnote) } }
            }
            .disabled(job != nil)
            .navigationTitle("取り込む").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("やめる") {
                        job?.cancel()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("取り込む") { run() }.disabled(job != nil || (audio == nil && parsed?.lines.isEmpty != false))
                }
            }
            .fileImporter(isPresented: $picking, allowedContentTypes: Self.types) { r in
                do { try pick(r.get()) } catch { self.error = error.localizedDescription }
            }
            .onChange(of: text) { _, t in read(t) }
        }
        .interactiveDismissDisabled(job != nil)
        .onDisappear {
            job?.cancel()
            if let audio { try? FileManager.default.removeItem(at: audio) }
        }
    }

    private func read(_ t: String) {
        let p = t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : parseTranscript(t)
        parsed = p
        if !(p?.speakers.contains(me) ?? false) { me = p?.speakers.first { ["自分", "me", "Me"].contains($0) } ?? "" }
        // 時計の時刻が入っていれば、始まりの時刻に使う（日付は、選んだもののまま）
        if let c = p?.clockStartMs, let d = Calendar.current.date(bySettingHour: c / 3_600_000, minute: c / 60_000 % 60, second: 0, of: at) { at = d }
    }

    private func pick(_ url: URL) throws {
        error = nil
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let v = try url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
        if let audio { try? FileManager.default.removeItem(at: audio) }
        audio = nil
        let ext = url.pathExtension.lowercased()
        var modified = v.contentModificationDate
        if ["txt", "md", "srt", "vtt"].contains(ext) {
            guard (v.fileSize ?? 0) <= 5 * 1024 * 1024 else { throw AppError(message: "文字起こしのファイルが大きすぎます（5MB まで）") }
            let d = try Data(contentsOf: url)
            guard let t = String(data: d, encoding: .utf8) ?? String(data: d, encoding: .shiftJIS) else { throw AppError(message: "この文字起こしは読めませんでした") }
            if let modified { at = modified }
            text = t
            read(t)
        } else {
            guard (v.fileSize ?? 0) <= 500 * 1024 * 1024 else { throw AppError(message: "ファイルが大きすぎます（500MB まで）") }
            let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("import-\(UUID().uuidString).\(ext)")
            try FileManager.default.copyItem(at: url, to: tmp)
            text = ""
            parsed = nil
            audio = tmp
            // ファイルの日時は録り終えた頃なので、長さの分だけ戻す
            if let r = try? AudioFileReader(tmp) { modified = modified?.addingTimeInterval(-Double(r.durationMs) / 1000) }
            if let modified { at = modified }
        }
        fileName = url.lastPathComponent
        if title.isEmpty { title = String(url.deletingPathExtension().lastPathComponent.prefix(80)) }
    }

    private func run() {
        error = nil
        job = Task {
            do {
                let id: String
                if let audio {
                    progress = 0
                    id = try await model.importAudio(audio, title: title, startedAt: at) { progress = $0 }
                } else if let parsed {
                    id = try model.importTranscript(parsed, title: title, startedAt: at, me: me.isEmpty ? nil : me)
                } else { return }
                dismiss()
                onDone(id)
            } catch is CancellationError {
            } catch { self.error = error.localizedDescription }
            progress = nil
            job = nil
        }
    }
}
