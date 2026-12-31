import SwiftUI
import UniformTypeIdentifiers

// 会議の詳細に足す欄（Mac アプリ・ブラウザ版と同じもの）：議事メモ・キャプチャ・前提と議題・AI に聞く・単語を登録して直す

/// 議事メモ（論点整理モードで作ったもの。17.7）
struct MinutesSection: View {
    let m: MeetingDoc
    @State private var full = false
    var body: some View {
        if let t = m.json["minutes"]["text"].string, !t.isEmpty {
            Section("議事メモ") {
                MarkdownLines(text: full ? t : String(t.prefix(600)) + (t.count > 600 ? "…" : ""))
                if t.count > 600 {
                    Button(full ? "閉じる" : "全文を読む") { full.toggle() }.font(.footnote)
                }
                ShareLink(item: t, subject: Text(m.title)) { Label("議事メモを送る", systemImage: "square.and.arrow.up") }.font(.footnote)
            }
        }
    }
}

/// 会議中に撮った画面・貼った画像（17.8）
struct CapturesSection: View {
    @Environment(AppModel.self) private var model
    let id: String
    let m: MeetingDoc
    var body: some View {
        let caps = m.json["captures"].array.compactMap { c -> (String, Int)? in c["file"].string.map { ($0, c["ms"].int ?? 0) } }
        if !caps.isEmpty {
            Section("キャプチャ \(caps.count)枚") {
                ScrollView(.horizontal) {
                    HStack(spacing: 10) {
                        ForEach(caps, id: \.0) { f, ms in CaptureThumb(id: id, file: f, ms: ms) }
                    }
                    .padding(.vertical, 4)
                }
            }
        }
    }
}

private struct CaptureThumb: View {
    @Environment(AppModel.self) private var model
    let id: String
    let file: String
    let ms: Int
    @State private var url: URL?
    @State private var open = false
    @State private var confirm = false
    @State private var error: String?
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Group {
                if let url {
                    AsyncImage(url: url) { img in img.resizable().scaledToFill() } placeholder: { ProgressView() }
                } else {
                    ProgressView()
                }
            }
            .frame(width: 180, height: 110).clipShape(RoundedRectangle(cornerRadius: 10))
            .onTapGesture { if url != nil { open = true } }
            .accessibilityElement(children: .ignore).accessibilityAddTraits(.isButton).accessibilityLabel("\(clock(ms)) の画像")
            Text(clock(ms)).font(.caption).monospacedDigit().foregroundStyle(.secondary)
        }
        .task { url = try? await model.fileURL(id, file: file) }
        .fullScreenCover(isPresented: $open) {
            ZStack(alignment: .topTrailing) {
                Color.black.ignoresSafeArea()
                if let url { AsyncImage(url: url) { $0.resizable().scaledToFit() } placeholder: { ProgressView() } }
                HStack(spacing: 20) {
                    Button { confirm = true } label: { Image(systemName: "trash.circle.fill").font(.title).foregroundStyle(.white) }.accessibilityLabel("画像を消す")
                    Button { open = false } label: { Image(systemName: "xmark.circle.fill").font(.title).foregroundStyle(.white) }.accessibilityLabel("閉じる")
                }
                .padding()
                if let error { Text(error).font(.footnote).foregroundStyle(.white).padding().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom) }
            }
            .confirmationDialog("この画像を消しますか？", isPresented: $confirm, titleVisibility: .visible) {
                Button("消す", role: .destructive) {
                    Task {
                        do {
                            try await model.deleteCapture(id, file: file)
                            open = false
                        } catch { self.error = "消せませんでした：\(error.localizedDescription)" }
                    }
                }
            } message: { Text("ほかの端末からも消えます。元に戻せません。") }
        }
    }
}

/// 議題と前提は同じエディターを使い、画像の参照先はこの一覧にある資料に限る。
private struct PrepFields: View {
    @Environment(AppModel.self) private var model
    @Binding var agenda: String
    @Binding var premises: String
    let currentFiles: () -> [JSON]
    let maxLength: Int?
    let addImage: (String, Data) async throws -> JSON

    var body: some View {
        let files = currentFiles()
        VStack(alignment: .leading, spacing: 8) {
            Text("議題（1 行に 1 つ）").font(.caption.weight(.semibold))
            PrepRichEditor(text: $agenda, label: "議題", files: files, maxLength: maxLength,
                           addImage: addImage, imageURL: imageURL)
            Text("前提条件（AI にだけ伝える）").font(.caption.weight(.semibold))
            PrepRichEditor(text: $premises, label: "前提条件", files: files, maxLength: maxLength,
                           addImage: addImage, imageURL: imageURL)
            Text("本文に追加した画像は、「AI に渡す」をオンにしたときだけ AI に送られます。")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private func imageURL(_ id: String) async throws -> URL {
        let types = ["image/png", "image/jpeg", "image/gif", "image/webp"]
        guard currentFiles().contains(where: { $0["id"].string == id && types.contains($0["type"].string ?? "") }) else {
            throw AppError(message: "資料に画像がありません")
        }
        return try await model.prepFileURL(id)
    }
}

/// 予定と会議の通常資料。画像をこのボタンから資料として付ける場合は以前と同じ AI 設定にする。
private struct PrepAttachmentButton: View {
    let addFile: (String, Data) async throws -> Void
    @State private var importing = false
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        Button { importing = true } label: {
            Label(busy ? "付けています…" : "資料を付ける", systemImage: "paperclip")
        }
        .buttonStyle(.borderless)
        .disabled(busy)
        .fileImporter(isPresented: $importing, allowedContentTypes: [.pdf, .image, .plainText, .commaSeparatedText, .data], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            busy = true
            error = nil
            Task {
                defer { busy = false }
                do {
                    for url in urls {
                        let data = try await Task.detached(priority: .userInitiated) {
                            let ok = url.startAccessingSecurityScopedResource()
                            defer { if ok { url.stopAccessingSecurityScopedResource() } }
                            let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                            guard size <= 20 * 1024 * 1024 else { throw AppError(message: "資料は1つ20MBまでです") }
                            return try Data(contentsOf: url)
                        }.value
                        try await addFile(url.lastPathComponent, data)
                    }
                } catch { self.error = error.localizedDescription }
            }
        }
        if let error { Text(error).font(.footnote).foregroundStyle(.red) }
    }
}

private extension JSON {
    var prepFileID: String { self["id"].string ?? "" }
}

/// 前提・議題（myrec の AI に伝えること。17.15）
struct PrepSection: View {
    @Environment(AppModel.self) private var model
    let id: String
    let m: MeetingDoc
    @State private var open = false
    @State private var error: String?

    var body: some View {
        let prep = m.json["prep"]
        let files = prep["files"].array
        Section {
            DisclosureGroup(isExpanded: $open) {
                // もう一方の欄や転送中の資料を古い値で戻さないよう、入力の都度、対象の欄だけを更新する。
                PrepFields(
                    agenda: Binding(get: { model.doc(id)?.json["prep"]["agenda"].string ?? "" }, set: { model.setPrep(id, agenda: $0) }),
                    premises: Binding(get: { model.doc(id)?.json["prep"]["premises"].string ?? "" }, set: { model.setPrep(id, premises: $0) }),
                    currentFiles: { model.doc(id)?.json["prep"]["files"].array ?? [] }, maxLength: nil,
                    addImage: { name, data in try await model.addMeetingPrepFile(id, name: name, data: data, image: true) }
                )
                ForEach(files, id: \.prepFileID) { file in
                    PrepFileRow(file: file, onToggleAi: { model.setPrepFileAi(id, fileId: file.prepFileID, ai: $0) }, onRemove: {
                        Task {
                            error = nil
                            do { try await model.removeMeetingPrepFile(id, fileId: file.prepFileID) }
                            catch { self.error = error.localizedDescription }
                        }
                    })
                }
                PrepAttachmentButton { name, data in
                    _ = try await model.addMeetingPrepFile(id, name: name, data: data, image: false)
                }
                if let error { Text(error).font(.footnote).foregroundStyle(.red) }
                Text("要約・議事メモ・「AI に聞く」が、ここに書いたことと「AI に渡す」資料を踏まえます。")
                    .font(.caption).foregroundStyle(.secondary)
            } label: {
                let n = prepTextLines(prep["agenda"].string ?? "").count
                let hasPremises = !prepTextLines(prep["premises"].string ?? "").isEmpty
                let summary = [n > 0 ? "議題 \(n)件" : nil, hasPremises ? "前提あり" : nil, files.isEmpty ? nil : "資料 \(files.count)件"].compactMap { $0 }.joined(separator: "・")
                HStack {
                    Text("前提・議題").fontWeight(.medium)
                    Spacer()
                    Text(summary.isEmpty ? "AI に伝えたいことを書く" : summary).font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
    }
}

/// この会議について AI（Claude）に聞く（17.6）
struct AskSection: View {
    @Environment(AppModel.self) private var model
    let id: String
    let m: MeetingDoc
    @State private var q = ""
    @State private var busy = false
    @State private var error: String?
    var body: some View {
        Section("AI に聞く") {
            ForEach(Array(m.json["qa"].array.enumerated()), id: \.offset) { _, x in
                VStack(alignment: .leading, spacing: 4) {
                    Text(x["q"].string ?? "").fontWeight(.semibold)
                    Text(x["a"].string ?? "").font(.callout).textSelection(.enabled)
                }
                .padding(.vertical, 2)
            }
            if busy { HStack { ProgressView().controlSize(.small); Text("考えています…").font(.footnote).foregroundStyle(.secondary) } }
            if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            HStack {
                TextField("この会議について質問", text: $q, axis: .vertical).lineLimit(1...4)
                Button {
                    let question = q.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !question.isEmpty else { return }
                    q = ""
                    busy = true
                    error = nil
                    Task {
                        do { try await model.askMeeting(id, question: question) } catch { self.error = error.localizedDescription; q = question }
                        busy = false
                    }
                } label: { Image(systemName: "arrow.up.circle.fill").font(.title2) }
                .disabled(busy || q.trimmingCharacters(in: .whitespaces).isEmpty)
                .accessibilityLabel("聞く")
            }
        }
    }
}

/// 単語を登録して、AI が字幕の聞き間違いを直す（17.14）
struct TermFixSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let id: String
    @State private var term = ""
    @State private var busy = false
    @State private var error: String?
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("例：テアトル", text: $term).autocorrectionDisabled()
                } header: { Text("正しい表記（社名・製品名・人名など）") } footer: {
                    Text("単語登録に足し、AI がこの会議の字幕から聞き間違い（「手当る」など）を探して直します。ふつうの言葉として通じる所は直しません。")
                }
                if let error { Section { Text(error).foregroundStyle(.red).font(.footnote) } }
            }
            .navigationTitle("単語を登録して直す").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("やめる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(busy ? "見直しています…" : "登録して直す") {
                        Task {
                            busy = true
                            error = nil
                            do {
                                let n = try await model.fixTerms(id, term: term)
                                model.toast = n > 0 ? "「\(term)」の聞き間違いを \(n) か所直しました" : "「\(term)」を登録しました。直す所はありませんでした"
                                dismiss()
                            } catch { self.error = error.localizedDescription }
                            busy = false
                        }
                    }
                    .disabled(busy || term.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        .presentationDetents([.medium])
    }
}

/// 議事メモ（Markdown）：見出し（#）は太字、箇条書き・番号はそのまま、**太字** も効かせる
struct MarkdownLines: View {
    let text: String
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(text.split(separator: "\n", omittingEmptySubsequences: false).enumerated()), id: \.offset) { _, raw in
                let line = String(raw).replacingOccurrences(of: #"^(\s*)- \[ \] "#, with: "$1☐ ", options: .regularExpression).replacingOccurrences(of: #"^(\s*)- \[[xX]\] "#, with: "$1☑ ", options: .regularExpression)
                let level = line.prefix(while: { $0 == "#" }).count
                if level > 0 {
                    let h = line.dropFirst(level).trimmingCharacters(in: .whitespaces)
                    Text(h).font(level <= 1 ? .headline : .subheadline.weight(.semibold)).padding(.top, 4)
                } else if line.trimmingCharacters(in: .whitespaces).isEmpty {
                    Color.clear.frame(height: 2)
                } else {
                    Text((try? AttributedString(markdown: line, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(line))
                        .font(.callout)
                }
            }
        }
        .textSelection(.enabled)
    }
}

/// 17.37 資料の 1 行：種類・名前（押すと開く）・AI に渡すか
struct PrepFileRow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    let file: JSON
    var onToggleAi: (Bool) -> Void
    var onRemove: () -> Void
    @State private var opening = false
    @State private var confirm = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Text(kind).font(.caption2.weight(.bold)).foregroundStyle(.secondary)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 5))
                Button {
                    guard let id = file["id"].string else { return }
                    opening = true
                    Task {
                        do { openURL(try await model.prepFileURL(id)) } catch { self.error = error.localizedDescription }
                        opening = false
                    }
                } label: {
                    Text(file["name"].string ?? "資料").lineLimit(1).truncationMode(.middle)
                }
                .buttonStyle(.borderless)
                .disabled(opening)
                Spacer(minLength: 4)
                Toggle("AI に渡す", isOn: Binding(get: { file["ai"].bool != false }, set: { onToggleAi($0) }))
                    .labelsHidden()
                    .accessibilityLabel("AI に渡す")
                Text("AI").font(.caption2).foregroundStyle(.secondary)
                Button(role: .destructive) { confirm = true } label: {
                    Image(systemName: "minus.circle").frame(width: 32, height: 36)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("「\(file["name"].string ?? "資料")」を外す")
                .confirmationDialog("この資料を外しますか？", isPresented: $confirm, titleVisibility: .visible) {
                    Button("外す", role: .destructive, action: onRemove)
                    Button("やめる", role: .cancel) {}
                } message: {
                    Text("議題や前提条件にこの画像があれば、本文からも外します。")
                }
            }
            if let error { Text(error).font(.caption2).foregroundStyle(.red) }
        }
        .frame(minHeight: 36)
    }

    private var kind: String {
        let t = file["type"].string ?? ""
        if t == "application/pdf" { return "PDF" }
        if t.hasPrefix("image/") { return "画像" }
        if t.contains("wordprocessing") { return "Word" }
        if t.contains("spreadsheet") { return "Excel" }
        if t.contains("presentation") { return "PPT" }
        return "文書"
    }
}

/// 同じ予定でだけ書き込みを直列化する。閉じてすぐ開いた場合は直前の保存が終わってから読む。
@MainActor
enum PrepWrites {
    private static var writes: [String: (id: UUID, done: Task<Void, Never>)] = [:]

    @discardableResult
    static func enqueue<T>(_ key: String, _ run: @escaping @MainActor () async throws -> T) -> Task<T, Error> {
        let previous = writes[key]?.done
        let id = UUID()
        let work = Task { @MainActor in
            await previous?.value
            return try await run()
        }
        let done = Task { @MainActor in
            _ = await work.result
            if writes[key]?.id == id { writes[key] = nil }
        }
        writes[key] = (id, done)
        return work
    }

    static func wait(for keys: [String]) async {
        for key in keys {
            while let done = writes[key]?.done { await done.value }
        }
    }
}

/// 予定の表示中はこの下書きを編集・録音開始・資料追加で共有する。
@MainActor
@Observable
final class EventPrepDraft {
    var agenda = "" { didSet { if loaded && oldValue != agenda { scheduleSave() } } }
    var premises = "" { didSet { if loaded && oldValue != premises { scheduleSave() } } }
    private(set) var files: [JSON] = []
    private(set) var loaded = false
    private(set) var loadError: String?
    private(set) var saveError: String?
    private(set) var saving = false
    private(set) var busy = false
    private(set) var fileError: String?
    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var version = 0
    @ObservationIgnored private var key = ""
    @ObservationIgnored private var start = ""
    @ObservationIgnored private var owner: AppModel?
    @ObservationIgnored private var user = ""
    @ObservationIgnored private var server = ""

    private var model: AppModel? {
        guard let owner, owner.userId == user, owner.serverURL == server else { return nil }
        return owner
    }

    func load(_ app: AppModel, event: GEvent) {
        guard !loaded, loading == nil else { return }
        owner = app
        user = app.userId
        server = app.serverURL
        start = nowIso(event.start)
        loadError = nil
        let keys = prepKeys(event)
        loading = Task {
            defer { loading = nil }
            do {
                await PrepWrites.wait(for: keys.read)
                guard let model else { return }
                let p = try await model.eventPrep(keys: keys.read)
                guard self.model != nil, let a = p["agenda"].string, let b = p["premises"].string,
                      let k = p["key"].string, keys.read.contains(k) else {
                    throw AppError(message: "議題・前提の応答を確認できませんでした")
                }
                key = p["updatedAt"].string == nil ? keys.write : k
                agenda = a
                premises = b
                files = p["files"].array
                loaded = true
            } catch { loadError = error.localizedDescription }
        }
    }

    private func scheduleSave() {
        version += 1
        timer?.cancel()
        saveError = nil
        saving = true
        timer = Task {
            do { try await Task.sleep(for: .milliseconds(800)) } catch { return }
            flush()
        }
    }

    func flush() {
        guard loaded, timer != nil else { return }
        timer?.cancel()
        timer = nil
        let revision = version, a = agenda, p = premises
        PrepWrites.enqueue(key) { [self] in
            guard let model else { return }
            do {
                _ = try await model.saveEventPrep(key: key, agenda: a, premises: p, start: start)
            } catch {
                if revision == version {
                    saveError = error.localizedDescription
                    model.toast = "議題・前提を保存できませんでした"
                }
            }
            if revision == version { saving = false }
        }
    }

    func retry() {
        scheduleSave()
        flush()
    }

    func add(_ name: String, _ data: Data, image: Bool) async throws -> JSON {
        try await PrepWrites.enqueue(key) { [self] in
            guard let model else { throw CancellationError() }
            let file = try await model.addEventPrepFile(key: key, name: name, data: data, image: image)
            files.append(file)
            return file
        }.value
    }

    func change(_ id: String, ai: Bool? = nil) {
        busy = true
        fileError = nil
        PrepWrites.enqueue(key) { [self] in
            defer { busy = false }
            guard let model else { return }
            do {
                if let ai {
                    files = try await model.setEventPrepFileAi(key: key, fileId: id, ai: ai)
                } else {
                    files = try await model.removeEventPrepFile(key: key, fileId: id)
                    // 転送中に編集した内容を含む最新の本文から、その資料の参照だけを外す。
                    agenda = stripPrepImages(agenda, fileId: id)
                    premises = stripPrepImages(premises, fileId: id)
                    flush()
                }
            } catch { fileError = error.localizedDescription }
        }
    }

    var snapshot: JSON? { meetingPrep(agenda: agenda, premises: premises, files: files) }

    /// 読み込み待ちで録音の開始を遅らせない。先に会議で編集された内容も上書きしない。
    func completeTransfer(to meetingID: String, initial: JSON?) {
        flush()
        Task {
            await loading?.value
            guard loaded else { return }
            await PrepWrites.wait(for: [key])
            guard let model, let prep = snapshot, prep != initial else { return }
            model.mutate(meetingID, pushAfter: 0.3) { m in
                if m.json["prep"] == (initial ?? .null) { m.json["prep"] = prep }
            }
        }
    }
}

/// 17.37 予定の議題・前提と資料（サーバーに置き、Mac・ブラウザ版と同じ）
struct EventPrepSection: View {
    @Environment(AppModel.self) private var model
    let event: GEvent
    @Bindable var draft: EventPrepDraft

    var body: some View {
        Section {
            if let error = draft.loadError {
                Text(error).font(.footnote).foregroundStyle(.red)
                Button("読み込みを再試行") { draft.load(model, event: event) }
            } else if !draft.loaded {
                ProgressView()
            } else {
                PrepFields(agenda: $draft.agenda, premises: $draft.premises, currentFiles: { draft.files }, maxLength: 8000,
                           addImage: { name, data in try await draft.add(name, data, image: true) })
                ForEach(draft.files, id: \.prepFileID) { file in
                    PrepFileRow(file: file, onToggleAi: { draft.change(file.prepFileID, ai: $0) },
                                onRemove: { draft.change(file.prepFileID) })
                    .swipeActions {
                        Button("外す", role: .destructive) { draft.change(file.prepFileID) }
                    }
                    .disabled(draft.busy)
                }
                PrepAttachmentButton { name, data in _ = try await draft.add(name, data, image: false) }
                if let error = draft.fileError { Text(error).font(.footnote).foregroundStyle(.red) }
                if let error = draft.saveError {
                    Text(error).font(.footnote).foregroundStyle(.red)
                    Button("保存を再試行") { draft.retry() }
                }
            }
        } header: {
            HStack {
                Text("議題・前提")
                Spacer()
                if draft.loaded && draft.saveError == nil { Text(draft.saving ? "保存中…" : "保存済み").font(.caption) }
            }
        } footer: {
            Text("この予定から会議を始めると、議題・前提と「AI に渡す」資料を AI が踏まえます。Mac・ブラウザ版と同じものです。")
        }
    }
}

/// 17.37 予定の議題・前提の鍵（Mac・ブラウザ版の prepKeys と同じ）
func prepKeys(_ e: GEvent) -> (read: [String], write: String) {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = TimeZone(identifier: "UTC")
    f.dateFormat = e.allDay ? "yyyy-MM-dd'T00:00'" : "yyyy-MM-dd'T'HH:mm"
    if e.allDay { f.timeZone = .current }
    let minute = f.string(from: e.start)
    guard let uid = e.uid, !uid.isEmpty else { return (["id:\(e.id)"], "id:\(e.id)") }
    return (["\(uid)|\(minute)", uid, "id:\(e.id)"], e.recurring ? "\(uid)|\(minute)" : uid)
}
