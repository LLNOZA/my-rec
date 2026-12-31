import SwiftUI

/// カレンダー（Google と直接つないだアカウント。17.17）。日ごとの予定、参加・ボット・録音・出欠、予定と記録の紐付け
struct CalendarTab: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var phase
    @State private var day = Calendar.current.startOfDay(for: Date())
    @State private var accounts: [(id: String, email: String, broken: Bool)] = []
    @State private var configured = true
    @State private var calendars: [GCalendar] = []
    /// 17.49 週の月曜 → その週の予定。読んだ週は覚えておき、前後の週も先に読んでおく
    @State private var weekEvents: [Date: [GEvent]] = [:]
    @State private var fetchedAt: [Date: Date] = [:]
    @State private var cache = GCalCache()
    @State private var restored = false
    @State private var loading = false
    @State private var error: String?
    @State private var selected: GEvent?
    @State private var showFilter = false
    @State private var hidden: Set<String> = Set(UserDefaults.standard.stringArray(forKey: "gcal.hidden") ?? [])
    @State private var path: [String] = []
    /// 17.48 横のページ：決めた日の前後 1 年。page は今見ているページの日。
    /// 並びは作り直すときだけ数える（以前は描くたびに 731 日を数え直していた）
    @State private var pages: [Date] = CalendarTab.pages(around: Calendar.current.startOfDay(for: Date()))
    @State private var page: Date?

    private var week: [Date] {
        let cal = Calendar.current
        let mon = monday(day)
        return (0..<7).map { cal.date(byAdding: .day, value: $0, to: mon)! }
    }
    private func monday(_ d: Date) -> Date {
        let cal = Calendar.current
        let wd = (cal.component(.weekday, from: d) + 5) % 7  // 月曜はじまり
        return cal.startOfDay(for: cal.date(byAdding: .day, value: -wd, to: d)!)
    }
    private static func pages(around d: Date) -> [Date] {
        let cal = Calendar.current
        return (-365...365).map { cal.date(byAdding: .day, value: $0, to: d)! }
    }
    private func inPages(_ d: Date) -> Bool { guard let a = pages.first, let b = pages.last else { return false }; return a <= d && d <= b }
    private func eventsOn(_ day: Date) -> [GEvent] {
        let cal = Calendar.current
        return (weekEvents[monday(day)] ?? []).filter { e in
            !hidden.contains(e.calendarId) && (e.allDay ? (e.start <= day && day < e.end) || cal.isDate(e.start, inSameDayAs: day) : cal.isDate(e.start, inSameDayAs: day))
        }
        .sorted { ($0.allDay ? 0 : 1, $0.start) < ($1.allDay ? 0 : 1, $1.start) }
    }
    private func color(_ e: GEvent) -> Color { Color(hex: calendars.first { $0.id == e.calendarId }?.color ?? "#8a8f98") }

    var body: some View {
        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                weekStrip.padding(.horizontal, 8).padding(.vertical, 6)
                Divider()
                if let error { Text(error).font(.footnote).foregroundStyle(.red).padding(.horizontal).padding(.top, 6) }
                if !configured {
                    message("管理者がブラウザ版の設定の「Google カレンダー」を入れると、Google のカレンダーをつなげます。")
                } else if accounts.isEmpty && !loading {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Google アカウント（ドメインはばらばらでよい）をつなぐと、予定が出ます。会議の参加・ボット・録音、出欠の返事ができます。").font(.footnote).foregroundStyle(.secondary)
                        Button { Task { await connect() } } label: { Label("Google アカウントをつなぐ", systemImage: "plus.circle") }
                    }
                    .padding()
                    Spacer()
                } else {
                    // 17.39 1 日の時間割。17.48 指に付いて横に動く（1 日ずつのページ）。縦のスクロールとは向きで分かれる
                    ScrollView(.horizontal) {
                        LazyHStack(spacing: 0) {
                            ForEach(pages, id: \.self) { d in
                                DayTimeline(
                                    day: d,
                                    events: eventsOn(d),
                                    loading: weekEvents[monday(d)] == nil,
                                    color: color,
                                    rec: { model.meetingFor($0) != nil },
                                    onTap: { selected = $0 },
                                    onRefresh: { await load(force: true) }
                                )
                                .containerRelativeFrame(.horizontal)
                            }
                        }
                        .scrollTargetLayout()
                    }
                    .scrollTargetBehavior(.paging)
                    .scrollIndicators(.hidden)
                    .scrollPosition(id: $page)
                    .onAppear { if page == nil { page = day } }
                    .onChange(of: page) { _, p in if let p, p != day { day = p } }
                    .onChange(of: day) { _, d in
                        // 週の帯・「今日」で日を変えたとき。ページの範囲の外なら、範囲を作り直す
                        if !inPages(d) { pages = CalendarTab.pages(around: d); page = d; return }
                        if page != d { withAnimation(.easeInOut(duration: 0.25)) { page = d } }
                    }
                }
            }
            .navigationTitle(dayTitle)
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: String.self) { DetailView(id: $0) }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("今日") { withAnimation { day = Calendar.current.startOfDay(for: Date()) } }
                        .disabled(Calendar.current.isDateInToday(day))
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showFilter = true } label: { Image(systemName: "line.3.horizontal.decrease.circle") }.accessibilityLabel("カレンダーを選ぶ")
                }
            }
            .sheet(item: $selected) { e in
                EventSheet(e: e, color: color(e), calendar: calendars.first { $0.id == e.calendarId }) { id in
                    selected = nil
                    path = [id]
                } onChanged: { Task { await load(force: true) } }
            }
            .sheet(isPresented: $showFilter) { filterSheet }
        }
        .task(id: week[0]) { await load(force: false) }
        .onChange(of: phase) { _, p in if p == .active { Task { await load(force: false, stale: 60) } } }
    }

    private func message(_ t: String) -> some View {
        VStack { Text(t).font(.footnote).foregroundStyle(.secondary).padding(); Spacer() }
    }

    private static let titleFormat: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "ja_JP")
        f.dateFormat = "M月d日（E）"
        return f
    }()
    private var dayTitle: String {
        (Calendar.current.isDateInToday(day) ? "今日 " : "") + CalendarTab.titleFormat.string(from: day)
    }

    private var weekStrip: some View {
        HStack(spacing: 4) {
            Button { day = Calendar.current.date(byAdding: .day, value: -7, to: day)! } label: { Image(systemName: "chevron.left") }.buttonStyle(.borderless).accessibilityLabel("前の週")
            ForEach(week, id: \.self) { d in
                let sel = Calendar.current.isDate(d, inSameDayAs: day)
                let today = Calendar.current.isDateInToday(d)
                let has = (weekEvents[week[0]] ?? []).contains { !hidden.contains($0.calendarId) && Calendar.current.isDate($0.start, inSameDayAs: d) }
                Button { day = d } label: {
                    VStack(spacing: 2) {
                        Text(["月", "火", "水", "木", "金", "土", "日"][(Calendar.current.component(.weekday, from: d) + 5) % 7]).font(.caption2).foregroundStyle(.secondary)
                        Text("\(Calendar.current.component(.day, from: d))").font(.callout.weight(sel ? .bold : .regular))
                            .frame(width: 32, height: 32)
                            .background(sel ? Color("AccentColor") : today ? Color("AccentColor").opacity(0.15) : .clear, in: Circle())
                            .foregroundStyle(sel ? Color.white : .primary)
                        Circle().fill(has ? Color.secondary : .clear).frame(width: 4, height: 4)
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderless)
            }
            Button { day = Calendar.current.date(byAdding: .day, value: 7, to: day)! } label: { Image(systemName: "chevron.right") }.buttonStyle(.borderless).accessibilityLabel("次の週")
        }
    }

    private var filterSheet: some View {
        NavigationStack {
            List {
                ForEach(Dictionary(grouping: calendars, by: \.account).sorted { $0.key < $1.key }, id: \.key) { acc, cals in
                    Section(acc) {
                        ForEach(cals) { c in
                            Toggle(isOn: Binding(get: { !hidden.contains(c.id) }, set: { on in
                                if on { hidden.remove(c.id) } else { hidden.insert(c.id) }
                                UserDefaults.standard.set(Array(hidden), forKey: "gcal.hidden")
                            })) {
                                HStack { Circle().fill(Color(hex: c.color)).frame(width: 10, height: 10); Text(c.title) }
                            }
                        }
                    }
                }
                Section {
                    ForEach(accounts, id: \.id) { a in
                        HStack { Text(a.email); Spacer(); if a.broken { Text("つなぎ直す").foregroundStyle(.orange) } }
                    }
                    Button { Task { await connect() } } label: { Label("Google アカウントをつなぐ", systemImage: "plus.circle") }
                } header: { Text("つないだアカウント") } footer: { Text("外すのは Mac アプリ・ブラウザ版のカレンダーの画面から行えます。") }
            }
            .navigationTitle("カレンダー").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("閉じる") { showFilter = false } } }
        }
    }

    private func connect() async {
        do { openURL(try await model.googleConnectURL()) } catch { self.error = error.localizedDescription }
    }

    /// 17.49 読み込みの順番：
    /// 1. 端末に置いた前回の分をすぐ出す（初めて開いたとき）
    /// 2. 今の週を読む（アカウント・カレンダー・予定は同時に頼む）
    /// 3. 前後の週を裏で読む（横に払って週をまたいでも、すぐ予定が出る）
    /// 読んでから stale 秒たっていない週は読み直さない。force（引っぱって更新・予定を変えたとき）は必ず読む
    private func load(force: Bool, stale: TimeInterval = 300) async {
        if !restored {
            restored = true
            #if DEBUG
            if ProcessInfo.processInfo.environment["MYREC_CLEAR_CACHE"] == "1" { try? FileManager.default.removeItem(at: GCalCache.url(model.userId)) }
            #endif
            if let c = GCalCache.load(model.userId) { cache = c; applyCache() }
        }
        let w0 = week[0]
        let cal = Calendar.current
        let fresh = { (w: Date) in fetchedAt[w].map { Date().timeIntervalSince($0) < stale } ?? false }
        if force || !fresh(w0) {
            if weekEvents[w0] == nil && accounts.isEmpty { loading = true }
            defer { loading = false }
            do {
                try await fetch(w0, meta: force || calendars.isEmpty || !fresh(w0))
                error = nil
            } catch {
                if Task.isCancelled { return }  // 週を変えて読むのをやめたとき
                self.error = error.localizedDescription
                return
            }
        }
        guard !accounts.isEmpty else { return }
        let around = [7, -7].map { cal.date(byAdding: .day, value: $0, to: w0)! }.filter { force || !fresh($0) }
        await withTaskGroup(of: Void.self) { g in
            for w in around { g.addTask { try? await fetch(w, meta: false) } }
        }
        saveCache(around: w0)
    }

    /// 1 週ぶんを読む。meta のときはアカウントとカレンダーも同時に読む
    private func fetch(_ w: Date, meta: Bool) async throws {
        let to = Calendar.current.date(byAdding: .day, value: 7, to: w)!
        #if DEBUG
        // 自動試験・画面の確認用：Google なしで予定を出す（MYREC_DEMO_DELAY_MS で読むのを遅らせる）
        if ProcessInfo.processInfo.environment["MYREC_DEMO_CALENDAR"] == "1" {
            if let ms = Double(ProcessInfo.processInfo.environment["MYREC_DEMO_DELAY_MS"] ?? "") { try await Task.sleep(for: .milliseconds(ms)) }
            let d = demoCalendar(w)
            cache.accounts = d.accounts
            cache.calendars = d.calendars
            (accounts, configured) = AppModel.parseGoogleAccounts(d.accounts)
            calendars = AppModel.parseGoogleCalendars(d.calendars)
            cache.weeks[GCalCache.key(w)] = d.events
            weekEvents[w] = AppModel.mergeGoogleEvents(d.events, calendars: calendars)
            fetchedAt[w] = Date()
            return
        }
        #endif
        async let ev = model.googleEventsRaw(from: w, to: to)
        if meta {
            async let a = model.googleAccountsRaw()
            async let c = model.googleCalendarsRaw()
            let (ar, cr) = try await (a, c)
            cache.accounts = ar
            cache.calendars = cr
            (accounts, configured) = AppModel.parseGoogleAccounts(ar)
            calendars = AppModel.parseGoogleCalendars(cr)
            if accounts.isEmpty {
                _ = try? await ev
                weekEvents = [:]
                cache.weeks = [:]
                return
            }
        }
        let er = try await ev
        cache.weeks[GCalCache.key(w)] = er
        weekEvents[w] = AppModel.mergeGoogleEvents(er, calendars: calendars)
        fetchedAt[w] = Date()
    }

    private func applyCache() {
        (accounts, configured) = AppModel.parseGoogleAccounts(cache.accounts)
        calendars = AppModel.parseGoogleCalendars(cache.calendars)
        let f = DateFormatter(); f.calendar = Calendar(identifier: .gregorian); f.dateFormat = "yyyy-MM-dd"; f.timeZone = .current
        for (k, r) in cache.weeks { if let d = f.date(from: k) { weekEvents[monday(d)] = AppModel.mergeGoogleEvents(r, calendars: calendars) } }
        if cache.accounts == .null { configured = true }
    }

    /// 端末に置くのは今の週の前後 4 週まで（ファイルが大きくならないように）
    private func saveCache(around w0: Date) {
        let cal = Calendar.current
        let keep = Set((-4...4).map { GCalCache.key(cal.date(byAdding: .day, value: $0 * 7, to: w0)!) })
        cache.weeks = cache.weeks.filter { keep.contains($0.key) }
        cache.saveInBackground(model.userId)
    }
}

private struct EventRow: View {
    let e: GEvent
    let color: Color
    let rec: Bool
    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Circle().fill(color).frame(width: 10, height: 10).padding(.top, 5)
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(e.title.isEmpty ? "（題名なし）" : e.title).fontWeight(.medium).strikethrough(e.myResponse == "declined").lineLimit(2)
                    if rec { Image(systemName: "record.circle").foregroundStyle(Color("AccentColor")).font(.caption) }
                }
                HStack(spacing: 6) {
                    Text(e.allDay ? "終日" : "\(hm(e.start))–\(hm(e.end))").monospacedDigit()
                    if e.url != nil { Image(systemName: "video").font(.caption2) }
                    if let r = e.myResponse, !e.organizerIsSelf, r != "accepted" { Text(rsvpLabel[r] ?? r).foregroundStyle(.orange) }
                }
                .font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .opacity(e.myResponse == "declined" ? 0.55 : 1)
        .contentShape(Rectangle())
    }
}

/// 予定の詳細：参加・ボット・録音・出欠・記録を開く
private struct EventSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss
    @State var e: GEvent
    let color: Color
    let calendar: GCalendar?
    var openMeeting: (String) -> Void
    var onChanged: () -> Void
    @State private var busy = false
    @State private var error: String?
    @State private var copied = false
    @State private var copiedReset: Task<Void, Never>?
    @State private var prep = EventPrepDraft()

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(alignment: .top) {
                        Circle().fill(color).frame(width: 12, height: 12).padding(.top, 6)
                        Text(e.title.isEmpty ? "（題名なし）" : e.title).font(.title3.weight(.semibold))
                    }
                    Text(whenText).foregroundStyle(.secondary)
                    if let c = calendar { Text("\(c.account)・\(c.title)").font(.footnote).foregroundStyle(.secondary) }
                    if !e.alsoIn.isEmpty { Text("ほかに：\(e.alsoIn.joined(separator: "、"))").font(.footnote).foregroundStyle(.secondary) }
                    // 17.83 場所を押すと Google マップで開く
                    if let url = locationURL(e.location) {
                        Link(destination: url) { Label(e.location, systemImage: "mappin.and.ellipse").font(.footnote).multilineTextAlignment(.leading) }
                    }
                }
                if let m = model.meetingFor(e) {
                    Section { Button { openMeeting(m.id) } label: { Label("記録を開く", systemImage: "record.circle") } }
                }
                if let u = e.url, let url = URL(string: joinURL(u, joinAs)) {
                    // 17.40 参加は大きく。Meet なら、この予定のアカウントで入る
                    Section {
                        Button { openURL(url) } label: {
                            VStack(spacing: 2) {
                                Label(isMeetURL(u) ? "Google Meet に参加" : "会議に参加", systemImage: "video.fill").font(.headline)
                                if let a = joinAs { Text("\(a) で入る").font(.caption) }
                            }
                            .frame(maxWidth: .infinity).padding(.vertical, 6)
                        }
                        .buttonStyle(.borderedProminent)
                        .listRowInsets(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
                        Button {
                            run {
                                openURL(url)
                                let current = prep.snapshot
                                let id = try await model.callBot(url: u, title: e.title, extra: model.eventExtra(e, prep: current))
                                prep.completeTransfer(to: id, initial: current)
                                model.toast = "ボットを呼びました"
                            }
                        } label: { Label("参加してボットを呼ぶ", systemImage: "video.badge.plus") }
                    } footer: { Text("iPhone ではほかのアプリの音を録れないので、オンライン会議はボットで録音します。") }
                }
                // 17.78 題名・日時・会議 URL・場所を、相手に送れる文でコピー
                Section {
                    Button { copyShareText() } label: { Label(copied ? "コピーしました" : "共有用にコピー", systemImage: copied ? "checkmark" : "doc.on.doc") }
                }
                Section {
                    Button {
                        run {
                            let current = prep.snapshot
                            try await model.startRecording(title: e.title, extra: model.eventExtra(e, prep: current))
                            if let id = model.live?.meetingId { prep.completeTransfer(to: id, initial: current) }
                            model.toast = "録音を始めました（会議の画面の下から開けます）"
                            dismiss()
                        }
                    } label: { Label("この予定で録音を始める（対面）", systemImage: "mic") }
                }
                if let r = e.myResponse, !e.organizerIsSelf {
                    Section("参加しますか？（\(rsvpLabel[r] ?? r)）") {
                        HStack {
                            ForEach([("accepted", "はい"), ("tentative", "未定"), ("declined", "いいえ")], id: \.0) { v, l in
                                Button(l) { run { try await model.rsvp(e.id, v); e.myResponse = v; onChanged() } }
                                    .buttonStyle(.bordered).tint(e.myResponse == v ? Color("AccentColor") : .secondary)
                            }
                        }
                    }
                }
                let guests = e.attendees.filter { !$0.isSelf }
                if !guests.isEmpty {
                    Section("参加者 \(guests.count)人") {
                        ForEach(guests, id: \.self) { a in
                            HStack {
                                Text(a.name.isEmpty ? (a.email ?? "") : a.name)
                                if a.organizer { Text("主催").font(.caption).foregroundStyle(.secondary) }
                                Spacer()
                                Text(rsvpLabel[a.response ?? "needsAction"] ?? "").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                if !e.notes.isEmpty { Section("メモ") { Text(htmlToText(e.notes)).font(.footnote).textSelection(.enabled) } }
                EventPrepSection(event: e, draft: prep)
                if let h = e.htmlLink, let url = URL(string: h) { Section { Link(destination: url) { Label("Google カレンダーで開く", systemImage: "arrow.up.right.square") } } }
                if let error { Text(error).foregroundStyle(.red).font(.footnote) }
            }
            .navigationTitle("予定").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("閉じる") { dismiss() } } }
            .disabled(busy)
        }
        .onAppear { prep.load(model, event: e) }
        .onDisappear { prep.flush() }
        .onChange(of: phase) { _, next in if next != .active { prep.flush() } }
    }

    private var joinAs: String? {
        guard let u = e.url, isMeetURL(u) else { return nil }
        if let me = e.attendees.first(where: { $0.isSelf })?.email, me.contains("@") { return me }
        if let a = calendar?.account, a.contains("@") { return a }
        return nil
    }

    private var whenText: String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "ja_JP")
        f.dateFormat = "M月d日（E）"
        return e.allDay ? "\(f.string(from: e.start)) 終日" : "\(f.string(from: e.start)) \(hm(e.start))–\(hm(e.end))"
    }

    /// 17.78 押したことが分かるよう、ラベルを 2 秒だけ変える（続けて押したら、最後に押したときから 2 秒）
    private func copyShareText() {
        UIPasteboard.general.string = eventShareText(e)
        copiedReset?.cancel()
        copied = true
        copiedReset = Task {
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { copied = false }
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

func hm(_ d: Date) -> String {
    let c = Calendar.current.dateComponents([.hour, .minute], from: d)
    return String(format: "%d:%02d", c.hour ?? 0, c.minute ?? 0)
}

extension Color {
    /// "#7c5cff" の形から
    init(hex: String) {
        var s = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        let v = UInt64(s, radix: 16) ?? 0x8a8f98
        self.init(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }
}

/// Google カレンダーのメモ欄（HTML）を、読める文にする。HTML でなければそのまま
func htmlToText(_ s: String) -> String {
    guard s.range(of: #"</?[a-zA-Z][^>]*>"#, options: .regularExpression) != nil else { return s }
    var t = s
    for (p, r) in [(#"(?i)<br\s*/?>"#, "\n"), (#"(?i)</(p|div|blockquote|li|h[1-6]|tr)>"#, "\n"), (#"(?i)<li[^>]*>"#, "・"), (#"<[^>]+>"#, "")] {
        t = t.replacingOccurrences(of: p, with: r, options: .regularExpression)
    }
    for (a, b) in [("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&amp;", "&")] {
        t = t.replacingOccurrences(of: a, with: b)
    }
    return t.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
}

/// 17.39 1 日の時間割。時刻の目盛りに予定を置き、重なる予定は横に並べる。今日なら今の時刻に線を引く
struct DayTimeline: View {
    let day: Date
    let events: [GEvent]
    let loading: Bool
    let color: (GEvent) -> Color
    let rec: (GEvent) -> Bool
    let onTap: (GEvent) -> Void
    let onRefresh: () async -> Void

    static let hourH: CGFloat = 60
    private let gutter: CGFloat = 46

    private var allDay: [GEvent] { events.filter(\.allDay) }
    private var timed: [GEvent] { events.filter { !$0.allDay } }

    var body: some View {
        VStack(spacing: 0) {
            if !allDay.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(allDay) { e in
                        Button { onTap(e) } label: {
                            HStack(spacing: 6) {
                                Text("終日").font(.caption2).foregroundStyle(.secondary)
                                Text(e.title.isEmpty ? "（題名なし）" : e.title).font(.footnote.weight(.medium)).lineLimit(1)
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 8).padding(.vertical, 5)
                            .background(color(e).opacity(0.18), in: RoundedRectangle(cornerRadius: 6))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 6)
                Divider()
            }
            ScrollViewReader { proxy in
                ScrollView {
                    ZStack(alignment: .topLeading) {
                        grid
                        GeometryReader { g in
                            let w = g.size.width - gutter - 6
                            ForEach(layout(timed), id: \.e.id) { p in
                                block(p.e)
                                    .frame(width: max(20, w / CGFloat(p.cols) - 2), height: max(22, height(p.e)))
                                    .offset(x: gutter + w / CGFloat(p.cols) * CGFloat(p.col), y: y(p.e.start))
                            }
                            if Calendar.current.isDateInToday(day) {
                                TimelineView(.periodic(from: .now, by: 60)) { ctx in
                                    HStack(spacing: 0) {
                                        Circle().fill(.red).frame(width: 8, height: 8)
                                        Rectangle().fill(.red).frame(height: 1.5)
                                    }
                                    .offset(x: gutter - 4, y: y(ctx.date) - 4)
                                    .allowsHitTesting(false)
                                }
                            }
                        }
                    }
                    .frame(height: Self.hourH * 24 + 12)
                    .padding(.top, 6)
                }
                .overlay {
                    if events.isEmpty {
                        Text(loading ? "読み込んでいます…" : "予定はありません")
                            .font(.footnote).foregroundStyle(.secondary)
                            .padding(.horizontal, 12).padding(.vertical, 6)
                            .background(.regularMaterial, in: Capsule())
                            .allowsHitTesting(false)
                    }
                }
                .refreshable { await onRefresh() }
                .onAppear { scroll(proxy, animated: false) }
                // 予定が読めたとき（はじめは空）だけ合わせる。読み直しのたびに縦の位置が跳ねないように
                .onChange(of: events.isEmpty) { was, now in if was && !now { scroll(proxy, animated: true) } }
            }
        }
    }

    /// 時刻の目盛り（1 時間ごとの線と時刻）
    private var grid: some View {
        VStack(spacing: 0) {
            ForEach(0..<24, id: \.self) { h in
                HStack(alignment: .top, spacing: 4) {
                    Text(String(format: "%d:00", h)).font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                        .frame(width: gutter - 8, alignment: .trailing)
                        .offset(y: -7)
                        .opacity(h == 0 ? 0 : 1)
                    VStack { Divider() }
                }
                .frame(height: Self.hourH, alignment: .top)
                .id(h)
            }
        }
    }

    private func block(_ e: GEvent) -> some View {
        let c = color(e)
        let declined = e.myResponse == "declined"
        let short = height(e) < 40
        return Button { onTap(e) } label: {
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    Text(e.title.isEmpty ? "（題名なし）" : e.title).font(.footnote.weight(.semibold)).lineLimit(short ? 1 : 2).strikethrough(declined)
                    if rec(e) { Image(systemName: "record.circle").font(.caption2).foregroundStyle(Color("AccentColor")) }
                    Spacer(minLength: 0)
                }
                if !short {
                    HStack(spacing: 4) {
                        Text("\(hm(e.start))–\(hm(e.end))").monospacedDigit()
                        if e.url != nil { Image(systemName: "video") }
                        if let r = e.myResponse, !e.organizerIsSelf, r != "accepted" { Text(rsvpLabel[r] ?? r).foregroundStyle(.orange) }
                    }
                    .font(.caption2).foregroundStyle(.secondary)
                    if !e.location.isEmpty, height(e) >= 64 { Text(e.location).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 6).padding(.vertical, 3)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(c.opacity(e.myResponse == "needsAction" || e.myResponse == "tentative" ? 0.08 : 0.2), in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(c.opacity(0.55), lineWidth: e.myResponse == "needsAction" || e.myResponse == "tentative" ? 1 : 0))
            .opacity(declined ? 0.55 : 1)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(e.title) \(hm(e.start))から\(hm(e.end))")
    }

    // この日の 0 時からの位置（前の日から続く予定は 0 時、次の日へ続く予定は 24 時で切る）
    private func y(_ d: Date) -> CGFloat {
        let s = Calendar.current.startOfDay(for: day)
        let m = min(max(d.timeIntervalSince(s) / 60, 0), 24 * 60)
        return CGFloat(m) / 60 * Self.hourH
    }
    private func height(_ e: GEvent) -> CGFloat { y(e.end) - y(e.start) }

    /// はじめの予定（今日なら今の時刻）の少し上まで送る
    private func scroll(_ proxy: ScrollViewProxy, animated: Bool) {
        let cal = Calendar.current
        let h: Int
        if cal.isDateInToday(day) { h = max(0, cal.component(.hour, from: Date()) - 1) }
        else if let f = timed.first { h = max(0, cal.component(.hour, from: max(f.start, cal.startOfDay(for: day))) - 1) }
        else { h = 8 }
        let target = min(h, 17)
        let a = UnitPoint(x: 0.5, y: 0.03)  // 時刻の文字が上で切れないよう少し下げる
        if animated { withAnimation { proxy.scrollTo(target, anchor: a) } } else { proxy.scrollTo(target, anchor: a) }
    }

    /// 重なる予定のかたまりごとに列を割り当てる
    private func layout(_ list: [GEvent]) -> [(e: GEvent, col: Int, cols: Int)] {
        let sorted = list.sorted { ($0.start, $1.end) < ($1.start, $0.end) }
        var out: [(e: GEvent, col: Int, cols: Int)] = []
        var cluster: [(e: GEvent, col: Int)] = []
        var colEnds: [Date] = []
        var clusterEnd = Date.distantPast
        func flush() {
            let n = max(1, colEnds.count)
            out += cluster.map { ($0.e, $0.col, n) }
            cluster = []
            colEnds = []
        }
        for e in sorted {
            // 短い予定も見えるよう、少なくとも 20 分ぶんの高さがあるものとして重なりを見る
            let end = max(e.end, e.start.addingTimeInterval(20 * 60))
            if e.start >= clusterEnd { flush() }
            if let i = colEnds.firstIndex(where: { $0 <= e.start }) {
                colEnds[i] = end
                cluster.append((e, i))
            } else {
                colEnds.append(end)
                cluster.append((e, colEnds.count - 1))
            }
            clusterEnd = max(clusterEnd, end)
        }
        flush()
        return out
    }
}

#if DEBUG
/// 画面の確認・自動試験用の予定（MYREC_DEMO_CALENDAR=1）
/// 返すのは /v1/google/accounts・calendars・events と同じ形の返事
func demoCalendar(_ weekStart: Date) -> (accounts: JSON, calendars: JSON, events: JSON) {
    let cals = [
        GCalendar(id: "c1", title: "仕事", color: "#4f7cff", account: "me@example.com", writable: true, primary: true),
        GCalendar(id: "c2", title: "営業チーム", color: "#16a37f", account: "me@example.com", writable: false, primary: false),
    ]
    let cal = Calendar.current
    let today = cal.startOfDay(for: Date())
    func at(_ d: Date, _ h: Int, _ m: Int) -> String { nowIso(cal.date(byAdding: .minute, value: h * 60 + m, to: d)!) }
    func ymd(_ d: Date) -> String { let f = DateFormatter(); f.dateFormat = "yyyy-MM-dd"; f.timeZone = .current; return f.string(from: d) }
    var evs: [JSON] = []
    func add(_ id: String, _ c: String, _ title: String, _ d: Date, _ h: Int, _ m: Int, _ mins: Int, url: Bool = false, loc: String = "", resp: String? = nil, organizer: Bool = true) {
        let j: JSON = .obj([
            "id": .str(id), "calendarId": .str(c), "title": .str(title),
            "start": .str(at(d, h, m)), "end": .str(at(d, h, m + mins)),
            "location": .str(loc), "url": url ? .str("https://meet.google.com/abc-defg-hij") : .null,
            "organizerIsSelf": .bool(organizer), "myResponse": .from(resp), "uid": .str("\(id)@demo"),
        ])
        evs.append(j)
    }
    for k in 0..<7 {
        let d = cal.date(byAdding: .day, value: k, to: weekStart)!
        add("std\(k)", "c1", "朝会", d, 9, 30, 15, url: true)
    }
    add("a", "c1", "見積もりの打ち合わせ（A社）", today, 10, 0, 60, url: true, loc: "A社 本社 5F")
    add("b", "c2", "営業定例", today, 10, 30, 60, url: true, resp: "needsAction", organizer: false)
    add("c", "c1", "昼食", today, 12, 0, 60)
    add("d", "c1", "1on1（佐藤さん）", today, 14, 0, 30)
    add("e", "c2", "デザインレビュー", today, 15, 0, 90, url: true, resp: "tentative", organizer: false)
    add("f", "c1", "移動", today, 17, 0, 20)
    evs.append(.obj(["id": .str("hol"), "calendarId": .str("c2"), "title": .str("展示会（幕張）"), "allDay": .bool(true),
                     "start": .str(ymd(today)), "end": .str(ymd(cal.date(byAdding: .day, value: 1, to: today)!))]))
    // 今日を含む週だけ、今日の予定を入れる
    let inWeek = today >= weekStart && today < cal.date(byAdding: .day, value: 7, to: weekStart)!
    let list = evs.filter { j in inWeek || (j["id"].string ?? "").hasPrefix("std") }
    return (
        .obj(["configured": .bool(true), "accounts": .arr([.obj(["id": .str("g1"), "email": .str("me@example.com"), "broken": .null])])]),
        .obj(["calendars": .arr(cals.map { .obj(["id": .str($0.id), "title": .str($0.title), "color": .str($0.color), "account": .str($0.account), "writable": .bool($0.writable), "default": .bool($0.primary)]) })]),
        .obj(["events": .arr(list)])
    )
}
#endif

/// 17.40 Google Meet の URL か
func isMeetURL(_ u: String) -> Bool { URLComponents(string: u)?.host == "meet.google.com" }

/// 17.40 Meet なら `authuser=メール` を付けて、そのアカウントで入る（すでに付いていれば変えない）
func joinURL(_ u: String, _ email: String?) -> String {
    guard let email, email.contains("@"), var c = URLComponents(string: u), c.host == "meet.google.com" else { return u }
    var q = c.queryItems ?? []
    if q.contains(where: { $0.name == "authuser" }) { return u }
    q.append(URLQueryItem(name: "authuser", value: email))
    c.queryItems = q
    return c.string ?? u
}

/// 17.83 場所を開く先。URL が入っていればその URL、ほかは Google マップの検索（アプリがあればアプリで開く）。eventShare.ts の locationHref と同じ
func locationURL(_ location: String) -> URL? {
    let s = location.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.isEmpty { return nil }
    if let r = s.range(of: #"https?://[^\s<>"、。，（）「」]+"#, options: [.regularExpression, .caseInsensitive]), let u = URL(string: String(s[r])) { return u }
    let ok = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
    guard let q = s.addingPercentEncoding(withAllowedCharacters: ok) else { return nil }
    return URL(string: "https://www.google.com/maps/search/?api=1&query=\(q)")
}

/// 17.78 予定を相手に送る文（題名・日時・会議 URL・場所）。Mac・ブラウザ版の eventShare.ts と同じ文にする。参加者・メモは入れない
func eventShareText(_ e: GEvent, now: Date = Date()) -> String {
    let title = e.title.trimmingCharacters(in: .whitespacesAndNewlines)
    let location = e.location.trimmingCharacters(in: .whitespacesAndNewlines)
    var lines = [title.isEmpty ? "（題名なし）" : title, shareWhen(e, now)]
    var urls: [String] = []
    if let raw = e.url?.trimmingCharacters(in: .whitespacesAndNewlines), shareMatch(raw, "^https?://") {
        let url = withoutAuthuser(raw)
        urls = [url, raw]
        lines.append("\(shareMatch(url, shareMeet) ? "Google Meet" : "会議 URL")：\(url)")
    }
    // 場所に会議 URL が入っているときは、同じものを 2 度出さない
    if !location.isEmpty, !urls.contains(where: { location.contains($0) }) { lines.append("場所：\(location)") }
    return lines.joined(separator: "\n")
}

private let shareMeet = #"^https?://meet\.google\.com(?=[/?#]|$)"#

private func shareMatch(_ s: String, _ pattern: String) -> Bool {
    s.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
}

/// Meet の authuser（自分のメール）だけを外す。ほかのパラメータは書き方も変えない
private func withoutAuthuser(_ url: String) -> String {
    guard shareMatch(url, shareMeet) else { return url }
    let hash = url.firstIndex(of: "#") ?? url.endIndex
    guard let q = url[..<hash].firstIndex(of: "?") else { return url }
    let query = url[url.index(after: q)..<hash]
    if query.isEmpty { return url }
    let rest = query.components(separatedBy: "&").filter { !shareMatch($0, "^authuser(=|$)") }.joined(separator: "&")
    return "\(url[..<q])\(rest.isEmpty ? "" : "?\(rest)")\(url[hash...])"
}

/// 12/24（木）14:00〜15:00。端末の暦・言語によらず、西暦と日本語の曜日にする
private func shareWhen(_ e: GEvent, _ now: Date) -> String {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = .current
    func md(_ d: Date) -> String {
        let c = cal.dateComponents([.year, .month, .day, .weekday], from: d)
        let year = c.year == cal.component(.year, from: now) ? "" : "\(c.year!)/"
        return "\(year)\(c.month!)/\(c.day!)（\(["日", "月", "火", "水", "木", "金", "土"][c.weekday! - 1])）"
    }
    func time(_ d: Date) -> String {
        String(format: "%02d:%02d", cal.component(.hour, from: d), cal.component(.minute, from: d))
    }
    if e.allDay {
        // 最後の日は、end が 0 時ならその前の日、時刻があればその日
        var last = e.start
        if e.end > e.start {
            let midnight = cal.component(.hour, from: e.end) == 0 && cal.component(.minute, from: e.end) == 0
            last = midnight ? cal.date(byAdding: .day, value: -1, to: e.end)! : e.end
        }
        return "\(md(e.start))\(cal.isDate(e.start, inSameDayAs: last) ? "" : "〜\(md(last))")終日"
    }
    return "\(md(e.start))\(time(e.start))〜\(cal.isDate(e.start, inSameDayAs: e.end) ? "" : md(e.end))\(time(e.end))"
}
