import AVFoundation
import SwiftUI

/// 会議の詳細：字幕の閲覧・手直し、録音の再生、書き出し
struct DetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    let id: String
    /// AI に聞く（すべての会議）の答えから開いたとき：その場面
    var startMs: Int? = nil
    @State private var editing: Utterance?
    @State private var fixing = false
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var confirmDelete = false
    @State private var confirmEnd = false
    @State private var player = PlayerModel()
    @State private var error: String?
    @State private var replacing = false
    private enum Pane { case split, notes, captions }
    @State private var portraitPane: Pane = .notes
    @State private var landscapePane: Pane = .split

    // iPhone の横向きは高さが compact。キーボードの出入りでは切り替えない。
    private var landscape: Bool { verticalSizeClass == .compact }
    private var pane: Pane { landscape ? landscapePane : portraitPane }

    private func panePicker(wide: Bool) -> some View {
        Picker("会議の表示", selection: wide ? $landscapePane : $portraitPane) {
            if wide { Text("横並び").tag(Pane.split) }
            Text("まとめ・メモ").tag(Pane.notes)
            Text("字幕").tag(Pane.captions)
        }
        .pickerStyle(.segmented)
    }

    private static let df: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "yyyy年M月d日（E） HH:mm"
        f.locale = Locale(identifier: "ja_JP")
        return f
    }()

    var body: some View {
        if let m = model.doc(id) {
            content(m)
        } else {
            ContentUnavailableView("この会議はありません", systemImage: "trash", description: Text("ほかの端末で削除されました。"))
        }
    }

    private func content(_ m: MeetingDoc) -> some View {
        let utts = model.visibleUtterances(id)
        let live = model.live?.meetingId == id
        let audio = model.hasAudio(id)
        let title = m.title.isEmpty ? "無題の会議" : m.title
        return VStack(spacing: 0) {
            if !landscape {
                panePicker(wide: false).padding(.horizontal, 16).padding(.vertical, 6)
            }
            if audio, !live {
                PlayerBar(player: player) { try await model.playbackURL(id) }
                    .padding(.horizontal, 16).padding(.vertical, 4)
            }
            Divider()
            panes(m, utterances: utts, live: live, audio: audio)
        }
        .navigationTitle(pane == .captions && !landscape ? title : "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if landscape {
                ToolbarItem(placement: .principal) {
                    panePicker(wide: true).frame(width: 324)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                actions(m, hasUtterances: !utts.isEmpty, live: live)
            }
        }
        .alert("名前を変える", isPresented: $renaming) {
            TextField("会議の名前", text: $newTitle)
            Button("保存") {
                let t = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { model.mutate(id) { $0.title = t } }
            }
            Button("やめる", role: .cancel) {}
        }
        .confirmationDialog("この会議を削除しますか？", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("削除する", role: .destructive) {
                player.stop()
                model.deleteMeeting(id)
                dismiss()
            }
        } message: { Text("字幕と録音が、ほかの端末からも消えます。元に戻せません。") }
        .confirmationDialog("この会議を終了しますか？", isPresented: $confirmEnd, titleVisibility: .visible) {
            Button("終了する") { model.mutate(id) { if $0.status == "active" { $0.endFromElsewhere() } } }
        } message: { Text("記録していた端末が止まっているときに使います。まだ録音している端末があれば、録音は止まらず、会議も記録中に戻ります。その場合は、その端末で終了してください。") }
        .sheet(isPresented: $replacing) {
            ReplaceSheet(count: { f in f.isEmpty ? 0 : utts.filter { $0.text.contains(f) }.count }) { f, r in
                var n = 0
                model.mutate(id) { n = $0.replaceAll(f, with: r) }
                model.toast = "\(n)件の発言を直しました"
            }
        }
        .sheet(item: $editing) { u in
            EditSheet(utterance: u) { text in model.mutate(id) { $0.editUtterance(id: u.id, text: text) } }
        }
        .sheet(isPresented: $fixing) { TermFixSheet(id: id) }
        .onDisappear { player.stop() }
        .task(id: startMs) { if let ms = startMs { jump(ms) } }
    }

    // List を差し替えずに配置だけを変え、各列のスクロール位置や入力中の本文を保つ。
    private func panes(_ m: MeetingDoc, utterances: [Utterance], live: Bool, audio: Bool) -> some View {
        let layout = pane == .split ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(ZStackLayout())
        return layout {
            notes(m, hasUtterances: !utterances.isEmpty, live: live, audio: audio)
                .opacity(pane == .captions ? 0 : 1)
                .disabled(pane == .captions)
                .allowsHitTesting(pane != .captions)
                .accessibilityHidden(pane == .captions)
            captions(m, utterances: utterances, audio: audio)
                .opacity(pane == .notes ? 0 : 1)
                .allowsHitTesting(pane != .notes)
                .accessibilityHidden(pane == .notes)
        }
        .listStyle(.plain)
        .scrollDismissesKeyboard(.interactively)
        .overlay {
            if pane == .split {
                Color(uiColor: .separator).frame(width: 1).allowsHitTesting(false)
            }
        }
    }

    private func notes(_ m: MeetingDoc, hasUtterances: Bool, live: Bool, audio: Bool) -> some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: landscape ? 3 : 6) {
                    Text(m.title.isEmpty ? "無題の会議" : m.title)
                        .font(landscape ? .headline : .title3.weight(.semibold))
                        .accessibilityIdentifier("meeting-detail-title")
                    HStack(spacing: 8) {
                        Text(Self.df.string(from: m.startedAt))
                        if let d = m.durationMin, !live { Text("\(max(1, d))分") }
                    }
                    .font(.footnote).foregroundStyle(.secondary)
                    if live { Badge(text: "録音中", color: Theme.rec) }
                    else if m.status == "active" { Badge(text: "記録中", color: Theme.rec) }
                    else if m.status == "interrupted" { Badge(text: "途中で止まりました", color: .orange) }
                }
                .listRowSeparator(.hidden)

                if let s = m.botStatus, s != "none" { botRow(m, s) }
                if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            }

            summarySection(m, hasUtterances: hasUtterances, live: live)
            MinutesSection(m: m)
            if !live { TodoSection(id: id, m: m, jump: audio ? { jump($0) } : nil) }
            MemoSection(id: id, m: m)
            CapturesSection(id: id, m: m)
            PrepSection(id: id, m: m)
            MeetingLinksSection(id: id)
            if hasUtterances { AskSection(id: id, m: m) }

            if !m.highlights.isEmpty {
                Section("印") {
                    ForEach(m.highlights) { h in
                        Button { jump(h.ms) } label: { timeRow(h.ms, h.text ?? "（発言なし）", nil) }.buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func captions(_ m: MeetingDoc, utterances utts: [Utterance], audio: Bool) -> some View {
        List {
            Section {
                if utts.isEmpty {
                    Text(m.botActive ? "録音ボットが録音しています。字幕はありません。" : "字幕はありません。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                ForEach(utts) { u in
                    Button { editing = u } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 8) {
                                Text(clock(u.startMs)).monospacedDigit()
                                Text(u.speakerLabel)
                                if u.revision > 0 { Text("手直し済み") }
                            }
                            .font(.caption).foregroundStyle(.secondary)
                            Text(u.text).foregroundStyle(.primary).multilineTextAlignment(.leading)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("meeting-caption-\(u.id)")
                    .swipeActions(edge: .leading) {
                        if audio {
                            Button { player.seek(toMs: u.startMs, load: { try await model.playbackURL(id) }) } label: { Label("ここから再生", systemImage: "play.fill") }.tint(Color("AccentColor"))
                        }
                    }
                }
            } header: { if !utts.isEmpty { Text("字幕（押すと直せます）") } }
        }
    }

    private func actions(_ m: MeetingDoc, hasUtterances: Bool, live: Bool) -> some View {
        Menu {
            Button { newTitle = m.title; renaming = true } label: { Label("名前を変える", systemImage: "pencil") }
            if hasUtterances { Button { replacing = true } label: { Label("検索と置換", systemImage: "arrow.left.arrow.right") } }
            if hasUtterances { Button { fixing = true } label: { Label("単語を登録して直す", systemImage: "character.book.closed") } }
            // 書き出す文は、押したときに作る（長い会議だと、描くたびに作ると重い）
            ShareLink(item: ExportText(doc: m), subject: Text(m.title), preview: SharePreview(m.title.isEmpty ? "会議" : m.title)) { Label("テキストで書き出す", systemImage: "square.and.arrow.up") }
            if let u = m.meetingUrl, let url = URL(string: u) { Link(destination: url) { Label("会議を開く", systemImage: "video") } }
            if m.status == "active", !live { Button { confirmEnd = true } label: { Label("会議を終了", systemImage: "stop.circle") } }
            if !live { Button(role: .destructive) { confirmDelete = true } label: { Label("削除", systemImage: "trash") } }
        } label: { Image(systemName: "ellipsis.circle") }.accessibilityLabel("操作")
    }

    private func jump(_ ms: Int) {
        guard model.hasAudio(id) else { return }
        player.seek(toMs: ms, load: { try await model.playbackURL(id) })
    }

    private func timeRow(_ ms: Int?, _ text: String, _ who: String?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(ms.map(clock) ?? "—").font(.caption).monospacedDigit().foregroundStyle(.secondary).frame(width: 44, alignment: .leading)
            VStack(alignment: .leading, spacing: 2) {
                Text(text).multilineTextAlignment(.leading)
                if let who { Text(who).font(.caption).foregroundStyle(.secondary) }
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
    }

    @ViewBuilder private func summarySection(_ m: MeetingDoc, hasUtterances: Bool, live: Bool) -> some View {
        let busy = model.summarizing.contains(id)
        Section {
            if let s = m.summary {
                Text(s.overview)
                ForEach([("決まったこと", s.decisions), ("課題", s.issues)], id: \.0) { label, items in
                    if !items.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(label).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                            ForEach(items) { it in
                                Button { if let ms = it.ms { jump(ms) } } label: { timeRow(it.ms, it.text, it.who) }.buttonStyle(.plain)
                            }
                        }
                    }
                }
                if s.truncated { Text("字幕が長いため、後ろの一部は読まずに作りました。").font(.footnote).foregroundStyle(.secondary) }
            } else if let t = m.summaryText {
                Text(t)
            } else if hasUtterances, !live {
                Text("字幕・メモ・印を Claude（Anthropic）に送って、決まったこと・課題・次にやることをまとめます。").font(.footnote).foregroundStyle(.secondary)
            }
            if hasUtterances, !live {
                Button {
                    Task {
                        do { try await model.summarize(id) } catch { self.error = error.localizedDescription }
                    }
                } label: {
                    HStack {
                        if busy { ProgressView().controlSize(.small) }
                        Text(busy ? "要約を作っています…" : m.summary != nil || m.summaryText != nil ? "要約を作り直す" : "要約を作る")
                    }
                }
                .disabled(busy)
            }
        } header: {
            if m.summary != nil || m.summaryText != nil || (hasUtterances && !live) { Text("要約") }
        }
    }

    @ViewBuilder private func botRow(_ m: MeetingDoc, _ s: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label("録音ボット：\(botStatusLabel[s] ?? s)", systemImage: "video.fill").font(.subheadline)
                Spacer()
                if m.botActive {
                    Button("退出させる") {
                        Task {
                            do { try await model.leaveBot(id) } catch { self.error = error.localizedDescription }
                        }
                    }
                    .font(.subheadline).buttonStyle(.bordered)
                }
            }
            if let e = m.botError { Text(e).font(.footnote).foregroundStyle(.secondary) }
        }
    }
}

/// 検索と置換：誤変換した固有名詞などを、まとめて直す
struct ReplaceSheet: View {
    @Environment(\.dismiss) private var dismiss
    var count: (String) -> Int
    var onReplace: (String, String) -> Void
    @State private var find = ""
    @State private var repl = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("さがす語（例：マイレック）", text: $find).textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("置きかえる語（例：myrec）", text: $repl).textInputAutocapitalization(.never).autocorrectionDisabled()
                } footer: {
                    Text(find.isEmpty ? "字幕の中の語を、まとめて直せます。直した発言には「手直し済み」が付きます。" : "\(count(find))件の発言に見つかりました")
                }
            }
            .navigationTitle("検索と置換").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("やめる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("すべて置きかえる") {
                        onReplace(find, repl)
                        dismiss()
                    }
                    .disabled(find.isEmpty || count(find) == 0)
                }
            }
        }
        .presentationDetents([.medium])
    }
}

struct EditSheet: View {
    @Environment(\.dismiss) private var dismiss
    let utterance: Utterance
    var onSave: (String) -> Void
    @State private var text: String
    @FocusState private var focused: Bool

    init(utterance: Utterance, onSave: @escaping (String) -> Void) {
        self.utterance = utterance
        self.onSave = onSave
        _text = State(initialValue: utterance.text)
    }

    var body: some View {
        NavigationStack {
            TextEditor(text: $text)
                .focused($focused)
                .padding(12)
                .navigationTitle("\(clock(utterance.startMs))　\(utterance.speakerLabel)").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("やめる") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("保存") {
                            let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !t.isEmpty { onSave(t) }
                            dismiss()
                        }
                    }
                }
        }
        .onAppear { focused = true }
        .presentationDetents([.medium, .large])
    }
}

/// 録音の再生
@MainActor
@Observable
final class PlayerModel {
    var playing = false
    var loading = false
    var time = 0.0
    var duration = 0.0
    var error: String?
    @ObservationIgnored private var player: AVPlayer?
    @ObservationIgnored private var observer: Any?

    private func prepare(_ load: () async throws -> URL) async -> Bool {
        if player != nil { return true }
        loading = true
        defer { loading = false }
        do {
            let url = try await load()
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
            try? AVAudioSession.sharedInstance().setActive(true)
            let p = AVPlayer(url: url)
            observer = p.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.25, preferredTimescale: 600), queue: .main) { [weak self] t in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.time = t.seconds
                    if let d = p.currentItem?.duration.seconds, d.isFinite { self.duration = d }
                    if self.duration > 0, t.seconds >= self.duration - 0.05 { self.playing = false }
                }
            }
            player = p
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    func toggle(load: @escaping () async throws -> URL) {
        Task {
            guard await prepare(load), let p = player else { return }
            if playing {
                p.pause()
            } else {
                if duration > 0, time >= duration - 0.05 { await p.seek(to: .zero) }
                p.play()
            }
            playing.toggle()
        }
    }

    func seek(toMs ms: Int, load: @escaping () async throws -> URL) {
        Task {
            guard await prepare(load), let p = player else { return }
            await p.seek(to: CMTime(seconds: Double(ms) / 1000, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
            p.play()
            playing = true
        }
    }

    func scrub(to s: Double) {
        time = s
        player?.seek(to: CMTime(seconds: s, preferredTimescale: 600))
    }

    func stop() {
        player?.pause()
        if let observer { player?.removeTimeObserver(observer) }
        observer = nil
        player = nil
        playing = false
    }
}

struct PlayerBar: View {
    @Bindable var player: PlayerModel
    var load: () async throws -> URL

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 12) {
                Button { player.toggle(load: load) } label: {
                    if player.loading { ProgressView().frame(width: 36, height: 36) }
                    else { Image(systemName: player.playing ? "pause.circle.fill" : "play.circle.fill").font(.system(size: 36)) }
                }
                .buttonStyle(.plain).foregroundStyle(Color("AccentColor"))
                .accessibilityLabel(player.playing ? "止める" : "再生")
                Slider(value: Binding(get: { player.time }, set: { player.scrub(to: $0) }), in: 0...max(player.duration, 1))
                    .disabled(player.duration == 0)
                Text(clock(Int(player.time * 1000))).font(.caption).monospacedDigit().foregroundStyle(.secondary)
            }
            if let e = player.error { Text(e).font(.footnote).foregroundStyle(.red) }
        }
    }
}

/// 書き出す文（共有するときに作る）
struct ExportText: Transferable {
    let doc: MeetingDoc
    static var transferRepresentation: some TransferRepresentation {
        ProxyRepresentation { (e: ExportText) in e.doc.exportText() }
    }
}
