import SwiftUI

// 会議のメモ（AI で書く。17.88）と「次にやること」（17.85）。中身は Mac アプリ・ブラウザ版と同じ所に入る

/// 次にやること：済みにする・直す・足す・消す
struct TodoSection: View {
    @Environment(AppModel.self) private var model
    let id: String
    let m: MeetingDoc
    var jump: ((Int) -> Void)?
    @State private var editing: TodoItem?
    @State private var text = ""
    @FocusState private var adding: Bool

    var body: some View {
        let items = m.todoItems
        Section {
            ForEach(items) { t in
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Button {
                        var x = t
                        x.done.toggle()
                        model.mutate(id) { $0.setTodo(t, to: x) }
                    } label: {
                        Image(systemName: t.done ? "checkmark.circle.fill" : "circle").font(.title3).foregroundStyle(t.done ? Color("AccentColor") : Color.secondary)
                    }
                    .accessibilityLabel(t.done ? "「\(t.text)」を終わっていないに戻す" : "「\(t.text)」を済みにする")
                    Button { editing = t } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(t.text).strikethrough(t.done).foregroundStyle(t.done ? Color.secondary : Color.primary).multilineTextAlignment(.leading)
                            if !t.who.isEmpty { Text(t.who).font(.caption).foregroundStyle(.secondary) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                    }
                    if let ms = t.ms, let jump { Button { jump(ms) } label: { Text(clock(ms)).font(.caption).monospacedDigit() } }
                }
                .buttonStyle(.borderless)
                .swipeActions { Button("消す", role: .destructive) { model.mutate(id) { $0.setTodo(t, to: nil) } } }
            }
            TextField("やることを足す", text: $text)
                .focused($adding).submitLabel(.done)
                .onSubmit {
                    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    text = ""
                    guard !t.isEmpty else { return }
                    model.mutate(id) { $0.addTodo(t) }
                    adding = true
                }
                .sheet(item: $editing) { t in
                    TodoSheet(item: t) { after in model.mutate(id) { $0.setTodo(t, to: after) } }
                }
        } header: {
            Text(items.isEmpty ? "次にやること" : "次にやること　\(items.filter(\.done).count)/\(items.count)")
        }
    }
}

private struct TodoSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State var item: TodoItem
    var onSave: (TodoItem?) -> Void

    var body: some View {
        NavigationStack {
            Form {
                TextField("内容", text: $item.text, axis: .vertical)
                TextField("担当", text: $item.owner)
                TextField("期限（例：金曜、1/8）", text: $item.due)
                Toggle("済み", isOn: $item.done)
                Button("消す", role: .destructive) {
                    onSave(nil)
                    dismiss()
                }
            }
            .navigationTitle("次にやること").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("やめる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        onSave(item)
                        dismiss()
                    }
                    .disabled(item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

/// 会議のメモ。押すと書ける
struct MemoSection: View {
    let id: String
    let m: MeetingDoc
    @State private var open = false

    var body: some View {
        Section("メモ") {
            if let n = m.notes { MarkdownLines(text: n) }
            Button { open = true } label: { Label(m.notes == nil ? "メモを書く・AI に書かせる" : "メモを直す・AI で足す", systemImage: "square.and.pencil") }
                .sheet(isPresented: $open) { MemoSheet(id: id, live: false) }
        }
    }
}

/// メモを書く画面。AI の下書きは末尾に足す（いまの文は変えない）
struct MemoSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let id: String
    let live: Bool
    @State private var text = ""
    @State private var saved = ""
    @State private var loaded = false
    @State private var instruction = ""
    @State private var busy: String?
    @State private var undo: (before: String, after: String)?
    @State private var error: String?

    private static let action = "決まったことと、次にやること（担当と期限が分かれば添えて、チェックで）をまとめる"
    /// Mac・ブラウザ版の MemoNotes.tsx の RECIPES と同じ
    private var recipes: [(String, String)] {
        live
            ? [
                ("ここまでをまとめる", "ここまでの話を、話題ごとの見出しと箇条書きでまとめる"),
                ("決まったこと・やること", "ここまでで\(Self.action)"),
                ("直近の話だけ", "直近 5 分ほどの話だけを、箇条書きでまとめる"),
            ]
            : [
                ("議事録にする", "会議全体を議事録としてまとめる。話題ごとの見出しと要点、決まったこと、次にやること（チェックで。担当と期限が分かれば添える）"),
                ("決まったこと・やること", Self.action),
                ("相手の要望・懸念", "相手の要望・懸念・宿題にされたことをまとめる"),
                ("数字・日付・固有名詞", "話に出た金額・数量・日付・会社名・人名・製品名を、何の話かが分かるように並べる"),
            ]
    }

    var body: some View {
        let remote = model.doc(id)?.json["notes"].string ?? ""
        let canWrite = !model.visibleUtterances(id).isEmpty
        NavigationStack {
            VStack(spacing: 10) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(recipes, id: \.0) { r in
                            Button(busy == r.0 ? "書いています…" : r.0) { write(r.0, r.1) }.buttonStyle(.bordered).buttonBorderShape(.capsule).font(.footnote.weight(.semibold))
                        }
                    }
                    .padding(.horizontal, 16)
                }
                HStack {
                    TextField(canWrite ? "AI に書いてほしいこと" : "字幕ができると、AI に書かせられます", text: $instruction).textFieldStyle(.roundedBorder).submitLabel(.send).onSubmit { write("指示", instruction) }
                    if busy == "指示" { ProgressView() }
                }
                .padding(.horizontal, 16)
                if let error { Text(error).font(.footnote).foregroundStyle(.red).padding(.horizontal, 16) }
                if let u = undo, u.after == text {
                    HStack {
                        Text("メモの末尾に足しました").foregroundStyle(.secondary)
                        Button("元に戻す") {
                            text = u.before
                            undo = nil
                        }
                    }
                    .font(.footnote)
                }
                TextEditor(text: $text).padding(.horizontal, 12).accessibilityLabel("メモ")
            }
            .padding(.top, 10)
            .navigationTitle("メモ").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("閉じる") { dismiss() } } }
        }
        .onAppear {
            guard !loaded else { return }
            text = remote
            saved = remote
            loaded = true
        }
        .onChange(of: text) { _, t in
            guard loaded, t != saved else { return }
            saved = t
            model.setNotes(id, t)
        }
        // ほかの端末や AI（MCP）が書いた分を、開いたまま受け取る
        .onChange(of: remote) { _, r in
            guard loaded, r != saved else { return }
            saved = r
            text = r
        }
    }

    private func write(_ label: String, _ what: String) {
        let ask = what.trimmingCharacters(in: .whitespacesAndNewlines)
        guard busy == nil, !ask.isEmpty else { return }
        guard !model.visibleUtterances(id).isEmpty else { return error = "字幕がないため、AI はまだ書けません" }
        busy = label
        error = nil
        Task {
            do {
                let t = try await model.draftMemo(id, ask)
                let before = text
                text = appendedNote(before, t)
                undo = (before, text)
                instruction = ""
            } catch { self.error = error.localizedDescription }
            busy = nil
        }
    }
}
