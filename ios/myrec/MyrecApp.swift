import SwiftUI

enum Theme {
    static let mint = Color(red: 0.31, green: 0.82, blue: 0.647)
    static let mintSoft = Color("AccentColor").opacity(0.14)
    static let rec = Color(red: 0.86, green: 0.22, blue: 0.2)
}

@main
struct MyrecApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .tint(Color("AccentColor"))
                #if DEBUG
                // 画面の試験用。シミュレータの表示の切り替えは、端末によって効かない
                .preferredColorScheme(ProcessInfo.processInfo.environment["MYREC_DEMO_DARK"] == "1" ? .dark : nil)
                #endif
        }
        .onChange(of: phase) { _, p in
            if p == .active {
                model.resumeIfInterrupted()
                model.pauseTalk(false)
                model.startLoop()
            } else if p == .background {
                model.pauseTalk(true)
                model.flushWrites()
                // 録音中は、字幕を送り続けるために止めない
                if model.live == nil { model.stopLoop() }
            }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if model.loggedIn { MainTabs() } else { LoginView() }
        }
        .overlay(alignment: .top) {
            if let t = model.toast {
                Text(t)
                    .font(.footnote)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
                    .padding(.horizontal, 16).padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .task(id: t) {
                        try? await Task.sleep(nanoseconds: 4_000_000_000)
                        withAnimation { model.toast = nil }
                    }
            }
        }
        .animation(.default, value: model.toast)
        .task {
            #if DEBUG
            // 自動試験用：環境変数でログインする（SIMCTL_CHILD_MYREC_SERVER など）
            let env = ProcessInfo.processInfo.environment
            if !model.loggedIn, let s = env["MYREC_SERVER"], let p = env["MYREC_PASSWORD"] {
                try? await model.login(server: s, email: env["MYREC_EMAIL"] ?? "", password: p)
            }
            #endif
            model.startLoop()
        }
    }
}

/// 会議・AI に聞く・カレンダー・会社・人（Mac アプリ・ブラウザ版の左のメニューと同じ）
struct MainTabs: View {
    #if DEBUG
    // 17.49 はじめはカレンダーを開く。画面の確認用：MYREC_TAB=home などで別のタブから
    @State private var tab = ProcessInfo.processInfo.environment["MYREC_TAB"] ?? "calendar"
    #else
    @State private var tab = "calendar"
    #endif
    var body: some View {
        TabView(selection: $tab) {
            HomeView().tabItem { Label("会議", systemImage: "list.bullet.rectangle") }.tag("home")
            AskAllView().tabItem { Label("AI に聞く", systemImage: "sparkles") }.tag("ask")
            CalendarTab().tabItem { Label("カレンダー", systemImage: "calendar") }.tag("calendar")
            DirectoryView().tabItem { Label("会社・人", systemImage: "person.2") }.tag("directory")
        }
    }
}

struct LoginView: View {
    @Environment(AppModel.self) private var model
    @State private var email = ""
    @State private var password = ""
    @State private var server = ""
    @State private var showServer = AppModel.defaultServer.isEmpty
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("myrec").font(.system(size: 40, weight: .bold, design: .rounded))
                    Text("会議を録音して、文字にします。").foregroundStyle(.secondary)
                }
                .padding(.top, 48).padding(.bottom, 12)
                if let note = model.loginNote {
                    Text(note).font(.footnote)
                        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
                }

                TextField("メールアドレス", text: $email)
                    .textContentType(.username).keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .padding(14).background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
                SecureField("パスワード", text: $password)
                    .textContentType(.password)
                    .padding(14).background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))

                if showServer {
                    TextField("サーバーの URL", text: $server)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .padding(14).background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
                }
                if let error { Text(error).font(.footnote).foregroundStyle(.red) }

                Button {
                    Task { await submit() }
                } label: {
                    HStack {
                        if busy { ProgressView().tint(.white) }
                        Text("ログイン").fontWeight(.semibold)
                    }
                    .frame(maxWidth: .infinity).padding(.vertical, 14)
                }
                .buttonStyle(.borderedProminent)
                .disabled(busy || password.isEmpty)

                if !showServer {
                    Button("サーバーを変える") { showServer = true }.font(.footnote)
                }
                Text("アカウントは管理者が作ります。Mac アプリ・ブラウザ版と同じメールアドレスとパスワードで入れます。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 24)
        }
        .onAppear { server = model.serverURL; if email.isEmpty { email = model.userEmail } }
    }

    private func submit() async {
        busy = true
        error = nil
        do {
            try await model.login(server: server.isEmpty ? AppModel.defaultServer : server, email: email, password: password)
        } catch {
            self.error = error.localizedDescription
        }
        busy = false
    }
}
