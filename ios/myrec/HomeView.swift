import SwiftUI

struct HomeView: View {
    @Environment(AppModel.self) private var model
    @State private var query = ""
    /// 絞り込みに使う語。1 文字ごとに絞ると重いので、検索ボタン（エンター）を押したときだけ変える
    @State private var applied = ""
    /// 絞り込んだ会議の ID（検索したときに 1 回だけ全文を調べ、打っている間は調べ直さない）
    @State private var hits: Set<String>?
    @State private var path: [String] = []
    @State private var showSettings = false
    @State private var showBot = false
    @State private var showImport = false
    @State private var showLive = false
    @State private var starting = false
    @State private var alert: String?

    private var list: [MeetingRowInfo] {
        let rows = model.meetingRows
        guard let hits else { return rows }
        return rows.filter { hits.contains($0.id) }
    }

    private func search(_ text: String) {
        let q = text.trimmingCharacters(in: .whitespaces)
        applied = q
        hits = q.isEmpty ? nil : Set(model.meetings.filter { $0.matches(q) }.map(\.id))
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let e = model.syncError {
                    Label(e, systemImage: "exclamationmark.icloud").font(.footnote).foregroundStyle(.secondary)
                }
                if let n = model.uploadNote {
                    Label(n, systemImage: "waveform.badge.exclamationmark").font(.footnote).foregroundStyle(.secondary)
                }
                ForEach(list) { m in
                    NavigationLink(value: m.id) { MeetingRow(m: m, live: model.live?.meetingId == m.id) }
                }
                .onDelete { idx in
                    let l = list
                    for i in idx where model.live?.meetingId != l[i].id { model.deleteMeeting(l[i].id) }
                }
            }
            .listStyle(.plain)
            .overlay {
                if list.isEmpty {
                    if applied.isEmpty {
                        ContentUnavailableView("会議はまだありません", systemImage: "waveform", description: Text("下の「録音を始める」で、目の前の会議を録音して文字にできます。"))
                    } else {
                        ContentUnavailableView.search(text: applied)
                    }
                }
            }
            .searchable(text: $query, prompt: "題名・発言をさがす")
            .onSubmit(of: .search) { search(query) }
            .onChange(of: query) { _, q in if q.trimmingCharacters(in: .whitespaces).isEmpty { search("") } }
            .refreshable { await model.sync() }
            .navigationTitle("会議")
            .navigationDestination(for: String.self) { DetailView(id: $0) }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showImport = true } label: { Image(systemName: "square.and.arrow.down") }.accessibilityLabel("録音・文字起こしを取り込む").disabled(model.live != nil)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showSettings = true } label: { Image(systemName: "gearshape") }.accessibilityLabel("設定")
                }
            }
            .safeAreaInset(edge: .bottom) { actionBar }
        }
        .sheet(isPresented: $showSettings) { SettingsView() }
        .sheet(isPresented: $showImport) { ImportSheet { id in path = [id] } }
        .sheet(isPresented: $showBot) { BotSheet { id in path = [id] } }
        .fullScreenCover(isPresented: $showLive) { LiveView() }
        .alert("始められませんでした", isPresented: Binding(get: { alert != nil }, set: { if !$0 { alert = nil } })) {
            Button("閉じる", role: .cancel) {}
        } message: { Text(alert ?? "") }
        .onChange(of: model.live == nil) { _, ended in if ended { showLive = false } }
    }

    @ViewBuilder private var actionBar: some View {
        VStack(spacing: 10) {
            if let live = model.live {
                Button { showLive = true } label: {
                    HStack(spacing: 10) {
                        Circle().fill(Theme.rec).frame(width: 10, height: 10)
                        Text("録音中").fontWeight(.semibold)
                        TimelineView(.periodic(from: .now, by: 1)) { c in
                            Text(clock(Int(c.date.timeIntervalSince(live.startedAt) * 1000))).monospacedDigit()
                        }
                        Spacer()
                        Text("開く").foregroundStyle(.secondary)
                        Image(systemName: "chevron.up").foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 16).padding(.vertical, 14)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
                }
                .buttonStyle(.plain)
            } else {
                HStack(spacing: 10) {
                    Button {
                        Task {
                            starting = true
                            do {
                                try await model.startRecording()
                                showLive = true
                            } catch { alert = error.localizedDescription }
                            starting = false
                        }
                    } label: {
                        Label("録音を始める", systemImage: "mic.fill").fontWeight(.semibold).frame(maxWidth: .infinity).padding(.vertical, 12)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(starting)

                    Button { showBot = true } label: {
                        Label("ボットを呼ぶ", systemImage: "video.fill").frame(maxWidth: .infinity).padding(.vertical, 12)
                    }
                    .buttonStyle(.bordered)
                }
            }
        }
        .padding(.horizontal, 16).padding(.top, 10).padding(.bottom, 8)
        .background(.bar)
    }
}

struct MeetingRow: View, Equatable {
    let m: MeetingRowInfo
    let live: Bool

    private static let df: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "M/d（E） HH:mm"
        f.locale = Locale(identifier: "ja_JP")
        return f
    }()

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(m.title.isEmpty ? "無題の会議" : m.title).font(.body.weight(.medium)).lineLimit(2)
            HStack(spacing: 8) {
                Text(Self.df.string(from: m.startedAt))
                if let d = m.durationMin, !live { Text("\(max(1, d))分") }
                if live { Badge(text: "録音中", color: Theme.rec) }
                else if m.botActive, let s = m.botStatus { Badge(text: "ボット：\(botStatusLabel[s] ?? s)", color: Color("AccentColor")) }
                else if m.status == "interrupted" { Badge(text: "中断", color: .orange) }
            }
            .font(.footnote).foregroundStyle(.secondary)
            if let s = m.snippet { Text(s).font(.footnote).foregroundStyle(.secondary).lineLimit(2) }
        }
        .padding(.vertical, 4)
    }
}

struct Badge: View {
    let text: String
    let color: Color
    var body: some View {
        Text(text).font(.caption.weight(.semibold)).foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 2)
            .background(color.opacity(0.14), in: Capsule())
    }
}

struct BotSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var onDone: (String) -> Void
    @State private var url = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://meet.google.com/…", text: $url, axis: .vertical)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    Button("クリップボードから貼る") { url = UIPasteboard.general.string ?? url }
                } header: { Text("会議 URL") } footer: {
                    Text("Zoom・Google Meet・Teams の会議に、録音ボット「\(model.botName)」が参加して録音します。参加者には録音していることが伝わります。")
                }
                if let error { Section { Text(error).foregroundStyle(.red).font(.footnote) } }
            }
            .navigationTitle("ボットを呼ぶ").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("やめる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("呼ぶ") {
                        Task {
                            busy = true
                            error = nil
                            do {
                                let id = try await model.callBot(url: url)
                                dismiss()
                                onDone(id)
                            } catch { self.error = error.localizedDescription }
                            busy = false
                        }
                    }
                    .disabled(busy || url.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        .presentationDetents([.medium])
    }
}
