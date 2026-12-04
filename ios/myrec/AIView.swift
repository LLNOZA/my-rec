import SwiftUI

/// AI に聞く（すべての会議。17.12）。答えの [#1 13:28] を押すと、その会議のその場面を開く
struct AskAllView: View {
    @Environment(AppModel.self) private var model
    @State private var items: [Item] = AskAllView.load()
    @State private var q = ""
    @State private var asking: String?
    @State private var error: String?
    @State private var path: [Jump] = []

    struct Source: Codable, Hashable { var n: Int; var meetingId: String; var title: String; var startedAt: String }
    struct Item: Codable, Identifiable, Hashable { var id: String; var q: String; var a: String; var sources: [Source]; var meetings: Int }
    struct Jump: Hashable { var id: String; var ms: Int? }

    static let key = "askAll.items"
    static func load() -> [Item] {
        guard let d = UserDefaults.standard.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([Item].self, from: d)) ?? []
    }
    private func save() { UserDefaults.standard.set(try? JSONEncoder().encode(Array(items.suffix(40))), forKey: Self.key) }

    private let suggest = ["先週の会議で決まったことは？", "まだ終わっていない ToDo と担当は？", "見積もりや金額の話が出た会議は？"]

    var body: some View {
        NavigationStack(path: $path) {
            ScrollViewReader { proxy in
                List {
                    if items.isEmpty && asking == nil {
                        Section {
                            Text("すべての会議の字幕・議事メモ・要約・メモから、Claude が関係する会議を探して答えます。答えの「#1 13:28」を押すと、その会議のその場面が開きます。")
                                .font(.footnote).foregroundStyle(.secondary)
                            ForEach(suggest, id: \.self) { s in Button(s) { Task { await ask(s) } } }
                        }
                    }
                    ForEach(items) { it in
                        Section {
                            Text(it.q).fontWeight(.semibold)
                            Text(attributed(it)).font(.callout).textSelection(.enabled)
                            if !it.sources.isEmpty {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text("\(it.meetings > 0 ? "\(it.meetings)件の会議から" : "")読んだ会議").font(.caption).foregroundStyle(.secondary)
                                    ForEach(it.sources, id: \.n) { s in
                                        Button { path.append(Jump(id: s.meetingId, ms: nil)) } label: {
                                            Text("#\(s.n) \(s.title)").font(.footnote).lineLimit(1)
                                        }
                                    }
                                }
                            }
                        }
                        .id(it.id)
                    }
                    if let a = asking {
                        Section {
                            Text(a).fontWeight(.semibold)
                            HStack { ProgressView().controlSize(.small); Text("会議を探して読んでいます…（数十秒かかることがあります）").font(.footnote).foregroundStyle(.secondary) }
                        }
                        .id("asking")
                    }
                    if let error { Text(error).font(.footnote).foregroundStyle(.red) }
                }
                .onChange(of: items.count) { _, _ in if let last = items.last { withAnimation { proxy.scrollTo(last.id, anchor: .top) } } }
            }
            .environment(\.openURL, OpenURLAction { url in
                // myrec-ask://<会議 ID>?ms=<ms>
                if url.scheme == "myrec-ask", let id = url.host {
                    let ms = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "ms" }?.value.flatMap(Int.init)
                    path.append(Jump(id: id, ms: ms))
                    return .handled
                }
                return .systemAction
            })
            .navigationTitle("AI に聞く")
            .navigationDestination(for: Jump.self) { j in DetailView(id: j.id, startMs: j.ms) }
            .toolbar {
                if !items.isEmpty {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("消す") { items = []; save() }
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                HStack {
                    TextField("すべての会議について質問", text: $q, axis: .vertical).lineLimit(1...4)
                        .padding(10).background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
                    Button { Task { await ask(q) } } label: { Image(systemName: "arrow.up.circle.fill").font(.title) }
                        .disabled(asking != nil || q.trimmingCharacters(in: .whitespaces).isEmpty)
                        .accessibilityLabel("聞く")
                }
                .padding(.horizontal, 16).padding(.vertical, 8).background(.bar)
            }
        }
    }

    private func ask(_ text: String) async {
        let question = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty, asking == nil else { return }
        asking = question
        q = ""
        error = nil
        do {
            let r = try await model.askAll(question, history: items.map { ($0.q, $0.a) })
            let sources = r["sources"].array.compactMap { s -> Source? in
                guard let n = s["n"].int, let id = s["meetingId"].string else { return nil }
                return Source(n: n, meetingId: id, title: s["title"].string ?? "", startedAt: s["startedAt"].string ?? "")
            }
            items.append(Item(id: ulid(now: Date()), q: question, a: (r["answer"].string ?? "").trimmingCharacters(in: .whitespacesAndNewlines), sources: sources, meetings: r["meetings"].int ?? 0))
            save()
        } catch {
            self.error = "Claude に質問できませんでした：\(error.localizedDescription)"
            q = question
        }
        asking = nil
    }

    /// 答えの [#2 13:28] を、その会議のその場面へのリンクにする
    private func attributed(_ it: Item) -> AttributedString {
        let text = it.a
        let re = try! NSRegularExpression(pattern: #"\[#(\d+)(?:[ 　]+(\d{1,2}):(\d{2}))?\]"#)
        var out = AttributedString()
        var last = text.startIndex
        for m in re.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let r = Range(m.range, in: text) else { continue }
            out += AttributedString(String(text[last..<r.lowerBound]))
            let n = Int(text[Range(m.range(at: 1), in: text)!]) ?? 0
            if let s = it.sources.first(where: { $0.n == n }) {
                var ms: Int?
                if let hr = Range(m.range(at: 2), in: text), let mr = Range(m.range(at: 3), in: text), let st = parseIso(s.startedAt) {
                    var c = Calendar.current.dateComponents([.year, .month, .day], from: st)
                    c.hour = Int(text[hr]); c.minute = Int(text[mr])
                    if let t = Calendar.current.date(from: c) {
                        var d = t.timeIntervalSince(st)
                        if d < -12 * 3600 { d += 24 * 3600 }
                        ms = max(0, Int(d * 1000))
                    }
                }
                var link = AttributedString(String(text[r]).replacingOccurrences(of: "[", with: "").replacingOccurrences(of: "]", with: ""))
                link.link = URL(string: "myrec-ask://\(s.meetingId)\(ms.map { "?ms=\($0)" } ?? "")")
                link.foregroundColor = Color("AccentColor")
                out += link
            } else {
                out += AttributedString(String(text[r]))
            }
            last = r.upperBound
        }
        out += AttributedString(String(text[last...]))
        return out
    }
}
