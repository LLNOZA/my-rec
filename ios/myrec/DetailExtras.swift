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

/// 前提・議題（myrec の AI に伝えること。17.15）
struct PrepSection: View {
    @Environment(AppModel.self) private var model
    let id: String
    let m: MeetingDoc
    @State private var agenda = ""
    @State private var premises = ""
    @State private var loaded = false
    @State private var open = false
    var body: some View {
        Section {
            DisclosureGroup(isExpanded: $open) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("議題（1 行に 1 つ）").font(.caption.weight(.semibold))
                    TextEditor(text: $agenda).frame(minHeight: 70).padding(4).background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                    Text("前提条件（AI にだけ伝える）").font(.caption.weight(.semibold))
                    TextEditor(text: $premises).frame(minHeight: 70).padding(4).background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                    let files = m.json["prep"]["files"].array
                    if !files.isEmpty {
                        Text("資料").font(.caption.weight(.semibold)).padding(.top, 4)
                        ForEach(files.indices, id: \.self) { i in
                            PrepFileRow(file: files[i]) { ai in
                                if let fid = files[i]["id"].string { model.setPrepFileAi(id, fileId: fid, ai: ai) }
                            }
                        }
                    }
                    Text("要約・議事メモ・「AI に聞く」が、ここに書いたことと「AI に渡す」資料を踏まえます。").font(.caption).foregroundStyle(.secondary)
                }
            } label: {
                let n = agenda.split(separator: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.count
                HStack {
                    Text("前提・議題").fontWeight(.medium)
                    Spacer()
                    Text(n > 0 || !premises.isEmpty ? [n > 0 ? "議題 \(n)件" : nil, premises.isEmpty ? nil : "前提あり"].compactMap { $0 }.joined(separator: "・") : "AI に伝えたいことを書く")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
        .onAppear {
            guard !loaded else { return }
            agenda = m.json["prep"]["agenda"].string ?? ""
            premises = m.json["prep"]["premises"].string ?? ""
            loaded = true
        }
        .onChange(of: agenda) { _, _ in if loaded { model.setPrep(id, agenda: agenda, premises: premises) } }
        .onChange(of: premises) { _, _ in if loaded { model.setPrep(id, agenda: agenda, premises: premises) } }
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
    @State private var opening = false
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

/// 17.37 予定の議題・前提と資料（サーバーに置き、Mac・ブラウザ版と同じ）。資料はこの iPhone からも付けられる
struct EventPrepSection: View {
    @Environment(AppModel.self) private var model
    let event: GEvent
    @State private var agenda = ""
    @State private var premises = ""
    @State private var files: [JSON] = []
    @State private var key = ""
    @State private var loaded = false
    @State private var saveTask: Task<Void, Never>?
    @State private var importing = false
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        Section {
            if !loaded {
                ProgressView()
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    Text("議題（1 行に 1 つ）").font(.caption.weight(.semibold))
                    TextEditor(text: $agenda).frame(minHeight: 110).padding(4).background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                    Text("前提条件（AI にだけ伝える）").font(.caption.weight(.semibold))
                    TextEditor(text: $premises).frame(minHeight: 110).padding(4).background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                }
                ForEach(files.indices, id: \.self) { i in
                    PrepFileRow(file: files[i]) { ai in
                        guard let fid = files[i]["id"].string else { return }
                        run { files = try await model.setEventPrepFileAi(key: key, fileId: fid, ai: ai) }
                    }
                    .swipeActions {
                        Button("外す", role: .destructive) {
                            guard let fid = files[i]["id"].string else { return }
                            run { files = try await model.removeEventPrepFile(key: key, fileId: fid) }
                        }
                    }
                }
                Button {
                    importing = true
                } label: {
                    Label(busy ? "付けています…" : "資料を付ける", systemImage: "paperclip")
                }
                .disabled(busy)
                if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            }
        } header: {
            Text("議題・前提")
        } footer: {
            Text("この予定から会議を始めると、議題・前提と「AI に渡す」資料を AI が踏まえます。Mac・ブラウザ版と同じものです。")
        }
        .task {
            guard !loaded else { return }
            let keys = prepKeys(event)
            key = keys.write
            do {
                let p = try await model.eventPrep(keys: keys.read)
                if p["updatedAt"].string != nil, let k = p["key"].string { key = k }
                agenda = p["agenda"].string ?? ""
                premises = p["premises"].string ?? ""
                files = p["files"].array
            } catch { self.error = error.localizedDescription }
            loaded = true
        }
        .onChange(of: agenda) { _, _ in scheduleSave() }
        .onChange(of: premises) { _, _ in scheduleSave() }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.pdf, .image, .plainText, .commaSeparatedText, .data], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            run {
                for u in urls {
                    let ok = u.startAccessingSecurityScopedResource()
                    defer { if ok { u.stopAccessingSecurityScopedResource() } }
                    let data = try Data(contentsOf: u)
                    files = try await model.addEventPrepFile(key: key, name: u.lastPathComponent, data: data)
                }
            }
        }
    }

    private func scheduleSave() {
        guard loaded else { return }
        saveTask?.cancel()
        let a = agenda, p = premises, k = key, start = nowIso(event.start)
        saveTask = Task {
            try? await Task.sleep(nanoseconds: 800_000_000)
            if Task.isCancelled { return }
            do { _ = try await model.saveEventPrep(key: k, agenda: a, premises: p, start: start) } catch { self.error = error.localizedDescription }
        }
    }

    private func run(_ f: @escaping () async throws -> Void) {
        Task {
            busy = true
            error = nil
            do { try await f() } catch { self.error = error.localizedDescription }
            busy = false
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
