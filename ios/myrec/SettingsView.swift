import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var confirmLogout = false

    private static let df: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "M/d HH:mm:ss"
        return f
    }()

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Form {
                Section("アカウント") {
                    LabeledContent("名前", value: model.userName.isEmpty ? "—" : model.userName)
                    LabeledContent("メール", value: model.userEmail.isEmpty ? "—" : model.userEmail)
                    LabeledContent("サーバー", value: model.serverURL.replacingOccurrences(of: "https://", with: ""))
                }

                Section {
                    Picker("エンジン", selection: $model.engine) {
                        ForEach(EngineKind.allCases) { Text($0.label).tag($0) }
                    }
                    Picker("言語", selection: $model.language) {
                        Text("日本語").tag("ja-JP")
                        Text("英語").tag("en-US")
                    }
                } header: { Text("文字起こし") } footer: {
                    Text(model.engine == .device
                        ? "iPhone 内蔵：音声を外に送らず、この iPhone の中で文字にします。無料です。"
                        : "OpenAI：区切った音声をサーバー経由で OpenAI に送って文字にします。精度が高く、利用料がかかります（キーは管理者がサーバーに入れます）。")
                }

                Section {
                    NavigationLink {
                        VocabularyView()
                    } label: {
                        LabeledContent("単語登録", value: model.vocabulary.isEmpty ? "なし" : "\(model.vocabulary.count) 語")
                    }
                } footer: { Text("社名・製品名・人名など、間違って文字になりやすい語を入れておくと、音声認識と要約がその表記に寄ります。") }

                Section {
                    TextField("ボットの名前", text: $model.botName)
                } header: { Text("録音ボット") } footer: { Text("会議の参加者一覧に出る名前です。") }

                Section("同期") {
                    LabeledContent("最後の同期", value: model.lastSyncedAt.map { Self.df.string(from: $0) } ?? "まだ")
                    if model.pendingCount > 0 { LabeledContent("まだ送っていないもの", value: "\(model.pendingCount) 件") }
                    if let e = model.syncError { Text(e).font(.footnote).foregroundStyle(.red) }
                    if let n = model.uploadNote { Text(n).font(.footnote).foregroundStyle(.secondary) }
                    Button {
                        Task { await model.sync() }
                    } label: {
                        HStack {
                            Text("今すぐ同期")
                            if model.syncing { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(model.syncing)
                }

                Section {
                    Button("ログアウト", role: .destructive) { confirmLogout = true }
                } footer: {
                    Text("myrec \(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "")")
                }
            }
            .navigationTitle("設定").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("閉じる") { dismiss() } } }
            .onChange(of: model.engine) { _, _ in model.savePrefs() }
            .onChange(of: model.language) { _, _ in model.savePrefs() }
            .onChange(of: model.botName) { _, _ in model.savePrefs(); model.pushBotName() }
            .confirmationDialog("ログアウトしますか？", isPresented: $confirmLogout, titleVisibility: .visible) {
                Button("ログアウトする", role: .destructive) {
                    Task {
                        await model.logout()
                        dismiss()
                    }
                }
            } message: {
                Text(model.pendingCount > 0 ? "まだ送っていないものが \(model.pendingCount) 件あります。ログアウトすると、この iPhone から消えます。" : "この iPhone の会議の控えを消します。クラウドの会議は残ります。")
            }
        }
    }
}

/// 単語登録（Mac アプリ・ブラウザ版と同じ一覧。サーバーに置く）
struct VocabularyView: View {
    @Environment(AppModel.self) private var model
    @State private var draft = ""
    @State private var error: String?
    @State private var busy = false

    private func save(_ terms: [String]) {
        busy = true
        error = nil
        Task {
            do { try await model.saveVocabulary(terms) } catch { self.error = error.localizedDescription }
            busy = false
        }
    }

    var body: some View {
        Form {
            Section {
                HStack {
                    TextField("例：myrec、ミライ工房", text: $draft).textInputAutocapitalization(.never).autocorrectionDisabled()
                    Button("足す") {
                        let words = draft.split(whereSeparator: { ",、\n".contains($0) }).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                        draft = ""
                        save(model.vocabulary + words.filter { !model.vocabulary.contains($0) })
                    }
                    .disabled(busy || draft.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            } footer: {
                Text("「、」で区切ると、まとめて足せます。すでに文字になった字幕は変わりません（会議の「検索と置換」で直せます）。")
            }
            if let error { Section { Text(error).font(.footnote).foregroundStyle(.red) } }
            Section("\(model.vocabulary.count) / 200 語") {
                if model.vocabulary.isEmpty { Text("まだ登録していません。").foregroundStyle(.secondary) }
                ForEach(model.vocabulary, id: \.self) { Text($0) }
                    .onDelete { idx in
                        var t = model.vocabulary
                        t.remove(atOffsets: idx)
                        save(t)
                    }
            }
        }
        .navigationTitle("単語登録").navigationBarTitleDisplayMode(.inline)
        .task { await model.loadVocabulary(); await model.loadPrefs() }
    }
}
