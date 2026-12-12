import SwiftUI

// 17.69・17.75 会社・人（Mac アプリ・ブラウザ版と同じサーバーの /v1/dir/ を読む）。
// 一覧も選ぶ所も全件は読まない：サーバーで探して、一覧は 50 件ずつ、選ぶ所は上位 20 件だけ出す。

// MARK: - 読んだ形

struct DirCompany: Identifiable, Hashable {
    var id: String, name: String, kind: String, domains: [String], note: String
    var people: Int, meetings: Int, lastMeetingAt: Date?, profile: [String: String]
    init(_ j: JSON) {
        id = j["id"].string ?? ""; name = j["name"].string ?? ""; kind = j["kind"].string ?? "external"
        domains = j["domains"].array.compactMap(\.string); note = j["note"].string ?? ""
        people = j["people"].int ?? 0; meetings = j["meetings"].int ?? 0; lastMeetingAt = parseIso(j["lastMeetingAt"].string)
        profile = dirProfile(j["profile"])
    }
}

struct DirPerson: Identifiable, Hashable {
    var id: String, name: String, emails: [String], companyId: String?, companyName: String?, title: String, note: String
    var meetings: Int, lastMeetingAt: Date?, profile: [String: String], isSelf: Bool
    init(_ j: JSON) {
        id = j["id"].string ?? ""; name = j["name"].string ?? ""; emails = j["emails"].array.compactMap(\.string)
        companyId = j["companyId"].string; companyName = j["companyName"].string; title = j["title"].string ?? ""; note = j["note"].string ?? ""
        meetings = j["meetings"].int ?? 0; lastMeetingAt = parseIso(j["lastMeetingAt"].string)
        profile = dirProfile(j["profile"]); isSelf = j["self"].bool ?? false
    }
}

struct DirMeetingHead: Identifiable, Hashable {
    var id: String, title: String, startedAt: Date?
    init(_ j: JSON) { id = j["id"].string ?? ""; title = j["title"].string ?? ""; startedAt = parseIso(j["startedAt"].string) }
}

private func dirProfile(_ j: JSON) -> [String: String] {
    guard case .obj(let o) = j else { return [:] }
    return o.compactMapValues { $0.string }
}

/// プロフィールの項目名（ブラウザ版の DirectoryProfile.tsx と同じ並び）
enum DirFields {
    static let company: [(String, [(String, String)])] = [
        ("会社概要", [("legalName", "正式名称"), ("industry", "業種"), ("business", "事業内容"), ("representative", "代表者"), ("founded", "設立"), ("employees", "従業員数"), ("capital", "資本金"), ("corporateNumber", "法人番号"), ("fiscalYearEnd", "決算期")]),
        ("所在地・連絡先", [("postalCode", "郵便番号"), ("address", "住所"), ("phone", "電話"), ("website", "Webサイト"), ("facebook", "Facebook"), ("linkedin", "LinkedIn")]),
    ]
    static let person: [(String, [(String, String)])] = [
        ("仕事・連絡先", [("department", "部署"), ("phone", "電話"), ("mobile", "携帯電話")]),
        ("人となり", [("hobbies", "趣味"), ("interests", "関心"), ("personality", "人柄"), ("communicationStyle", "コミュニケーション"), ("preferences", "好み・配慮事項")]),
        ("SNS・その他", [("facebook", "Facebook"), ("line", "LINE"), ("linkedin", "LinkedIn"), ("x", "X"), ("website", "Webサイト"), ("otherContacts", "その他の連絡先")]),
    ]
}

/// URL の問い合わせに入れる値（& や + も逃がす）
func dirQuery(_ s: String) -> String {
    s.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? ""
}

extension AppModel {
    /// 会社・人の道（/v1/dir/）を呼ぶ
    func dir(_ method: String, _ path: String, _ body: JSON? = nil) async throws -> JSON {
        guard let api else { throw APIError(status: 401, code: "no_login", message: "ログインしてください") }
        return try await api.send(method, path, json: body)
    }
    func searchCompanies(_ q: String, limit: Int, offset: Int = 0) async throws -> (total: Int, list: [DirCompany]) {
        let r = try await dir("GET", "/v1/dir/companies?q=\(dirQuery(q))&limit=\(limit)&offset=\(offset)")
        return (r["total"].int ?? 0, r["companies"].array.map(DirCompany.init))
    }
    func searchPeople(_ q: String, limit: Int, offset: Int = 0, noCompany: Bool = false) async throws -> (total: Int, list: [DirPerson]) {
        let r = try await dir("GET", "/v1/dir/people?q=\(dirQuery(q))&limit=\(limit)&offset=\(offset)\(noCompany ? "&noCompany=1" : "")")
        return (r["total"].int ?? 0, r["people"].array.map(DirPerson.init))
    }
}

private let ymd: DateFormatter = {
    let f = DateFormatter()
    f.locale = Locale(identifier: "ja_JP")
    f.dateFormat = "yyyy/M/d"
    return f
}()

// MARK: - 一覧（タブ）

struct DirectoryView: View {
    @Environment(AppModel.self) private var model
    @State private var tab = "companies"
    @State private var q = ""
    @State private var companies: [DirCompany] = []
    @State private var people: [DirPerson] = []
    @State private var total = 0
    @State private var loaded = false
    @State private var loadingMore = false
    @State private var error: String?
    private let page = 50

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Picker("表示", selection: $tab) {
                        Text("会社").tag("companies")
                        Text("人").tag("people")
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
                if let error {
                    Text(error).font(.footnote).foregroundStyle(.red)
                }
                Section {
                    if tab == "companies" {
                        ForEach(companies) { c in
                            NavigationLink { CompanyDetailView(id: c.id) } label: { CompanyRow(c: c) }
                                .onAppear { if c.id == companies.last?.id { Task { await more() } } }
                        }
                    } else {
                        ForEach(people) { p in
                            NavigationLink { PersonDetailView(id: p.id) } label: { PersonRow(p: p) }
                                .onAppear { if p.id == people.last?.id { Task { await more() } } }
                        }
                    }
                    if loaded && shown == 0 {
                        Text(q.isEmpty ? (tab == "companies" ? "まだ会社がありません。" : "まだ人がいません。") : "当てはまる\(tab == "companies" ? "会社" : "人")がありません。")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    if loadingMore { ProgressView().frame(maxWidth: .infinity) }
                } header: {
                    if loaded { Text(q.isEmpty ? "\(total)件" : "当てはまる \(total)件") }
                }
            }
            .navigationTitle("会社・人")
            .searchable(text: $q, prompt: tab == "companies" ? "会社名・業種・メモなど" : "名前・会社・メールなど")
            .refreshable { await load() }
            // 打つたびに読まない（止まってから 0.25 秒）。タブを変えたら最初から
            .task(id: "\(tab)|\(q)") {
                if loaded { try? await Task.sleep(nanoseconds: 250_000_000) }
                if Task.isCancelled { return }
                await load()
            }
        }
    }

    private var shown: Int { tab == "companies" ? companies.count : people.count }

    private func load() async {
        do {
            if tab == "companies" {
                let r = try await model.searchCompanies(q.trimmingCharacters(in: .whitespaces), limit: page)
                companies = r.list; total = r.total
            } else {
                let r = try await model.searchPeople(q.trimmingCharacters(in: .whitespaces), limit: page)
                people = r.list; total = r.total
            }
            error = nil
        } catch {
            if (error as? CancellationError) == nil { self.error = "会社・人を読めませんでした：\(error.localizedDescription)" }
        }
        loaded = true
    }

    private func more() async {
        guard !loadingMore, shown < total else { return }
        loadingMore = true
        defer { loadingMore = false }
        let query = q.trimmingCharacters(in: .whitespaces)
        do {
            if tab == "companies" {
                let r = try await model.searchCompanies(query, limit: page, offset: companies.count)
                let have = Set(companies.map(\.id))
                companies += r.list.filter { !have.contains($0.id) }; total = r.total
            } else {
                let r = try await model.searchPeople(query, limit: page, offset: people.count)
                let have = Set(people.map(\.id))
                people += r.list.filter { !have.contains($0.id) }; total = r.total
            }
        } catch {
            model.toast = error.localizedDescription
        }
    }
}

struct CompanyRow: View {
    var c: DirCompany
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(c.name).font(.body.weight(.semibold)).lineLimit(1)
                if c.kind == "internal" { Badge(text: "社内", color: .gray) }
            }
            if let s = [c.profile["industry"], c.domains.first].compactMap({ $0 }).first(where: { !$0.isEmpty }) {
                Text(s).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
            Text(["人 \(c.people)", "会議 \(c.meetings)", c.lastMeetingAt.map { "最終 \(ymd.string(from: $0))" }].compactMap { $0 }.joined(separator: "・"))
                .font(.caption).foregroundStyle(.secondary)
        }
    }
}

struct PersonRow: View {
    var p: DirPerson
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(p.name).font(.body.weight(.semibold)).lineLimit(1)
                if p.isSelf { Badge(text: "自分", color: .gray) }
            }
            Text([p.companyName ?? "会社なし", p.title].filter { !$0.isEmpty }.joined(separator: "・"))
                .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            Text(["会議 \(p.meetings)", p.lastMeetingAt.map { "最終 \(ymd.string(from: $0))" }].compactMap { $0 }.joined(separator: "・"))
                .font(.caption).foregroundStyle(.secondary)
        }
    }
}

// MARK: - 詳細

/// 入っているプロフィールの項目だけ出す（空の項目は出さない）
struct ProfileSections: View {
    var groups: [(String, [(String, String)])]
    var profile: [String: String]
    var body: some View {
        ForEach(groups, id: \.0) { group in
            let filled = group.1.filter { !(profile[$0.0] ?? "").isEmpty }
            if !filled.isEmpty {
                Section(group.0) {
                    ForEach(filled, id: \.0) { key, label in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(label).font(.caption).foregroundStyle(.secondary)
                            Text(profile[key] ?? "").textSelection(.enabled)
                        }
                    }
                }
            }
        }
    }
}

struct DirMeetingsSection: View {
    @Environment(AppModel.self) private var model
    var meetings: [DirMeetingHead]
    var body: some View {
        Section("会議（\(meetings.count)）") {
            if meetings.isEmpty { Text("まだ会議がありません。").font(.footnote).foregroundStyle(.secondary) }
            ForEach(meetings) { m in
                let row = HStack {
                    Text(m.startedAt.map { ymd.string(from: $0) } ?? "").font(.footnote).foregroundStyle(.secondary).frame(width: 84, alignment: .leading)
                    Text(m.title.isEmpty ? "（題名なし）" : m.title).lineLimit(1)
                }
                if model.doc(m.id) != nil {
                    NavigationLink { DetailView(id: m.id) } label: { row }
                } else {
                    row.foregroundStyle(.secondary)
                }
            }
        }
    }
}

struct CompanyDetailView: View {
    @Environment(AppModel.self) private var model
    var id: String
    @State private var company: DirCompany?
    @State private var people: [DirPerson] = []
    @State private var meetings: [DirMeetingHead] = []
    @State private var error: String?

    var body: some View {
        List {
            if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            if let c = company {
                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(c.name).font(.title3.weight(.semibold))
                        if !c.domains.isEmpty { Text(c.domains.joined(separator: "、")).font(.footnote).foregroundStyle(.secondary) }
                        Text(["人 \(c.people)", "会議 \(c.meetings)", c.kind == "internal" ? "社内" : nil].compactMap { $0 }.joined(separator: "・"))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                ProfileSections(groups: DirFields.company, profile: c.profile)
                if !c.note.isEmpty { Section("メモ") { Text(c.note).textSelection(.enabled) } }
                Section("人（\(people.count)）") {
                    if people.isEmpty { Text("まだ人がいません。").font(.footnote).foregroundStyle(.secondary) }
                    ForEach(people) { p in NavigationLink { PersonDetailView(id: p.id) } label: { PersonRow(p: p) } }
                }
                DirMeetingsSection(meetings: meetings)
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle(company?.name ?? "会社")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
    }

    private func load() async {
        do {
            let r = try await model.dir("GET", "/v1/dir/companies/\(dirQuery(id))")
            company = DirCompany(r["company"]); people = r["people"].array.map(DirPerson.init); meetings = r["meetings"].array.map(DirMeetingHead.init)
            error = nil
        } catch { self.error = error.localizedDescription }
    }
}

struct PersonDetailView: View {
    @Environment(AppModel.self) private var model
    var id: String
    @State private var person: DirPerson?
    @State private var meetings: [DirMeetingHead] = []
    @State private var error: String?
    @State private var picking = false

    var body: some View {
        List {
            if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            if let p = person {
                Section {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(p.name).font(.title3.weight(.semibold))
                        if !p.title.isEmpty { Text(p.title).font(.footnote).foregroundStyle(.secondary) }
                    }
                }
                Section("会社") {
                    if let cid = p.companyId, let name = p.companyName {
                        NavigationLink { CompanyDetailView(id: cid) } label: { Text(name) }
                    } else {
                        Text("会社なし").foregroundStyle(.secondary)
                    }
                    Button(p.companyId == nil ? "会社を選ぶ" : "会社を変える") { picking = true }
                }
                if !p.emails.isEmpty {
                    Section("メールアドレス") { ForEach(p.emails, id: \.self) { Text($0).textSelection(.enabled) } }
                }
                ProfileSections(groups: DirFields.person, profile: p.profile)
                if !p.note.isEmpty { Section("メモ") { Text(p.note).textSelection(.enabled) } }
                DirMeetingsSection(meetings: meetings)
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle(person?.name ?? "人")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
        .sheet(isPresented: $picking) {
            DirPickerSheet(kind: .company, title: "会社を選ぶ", exclude: Set([person?.companyId].compactMap { $0 }), allowNone: person?.companyId != nil,
                           suggest: { await suggestCompanies(model, personId: id, emails: []) }) { picked in
                Task { await setCompany(picked?.id) }
            }
        }
    }

    private func load() async {
        do {
            let r = try await model.dir("GET", "/v1/dir/people/\(dirQuery(id))")
            person = DirPerson(r["person"]); meetings = r["meetings"].array.map(DirMeetingHead.init)
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func setCompany(_ cid: String?) async {
        do {
            let r = try await model.dir("PATCH", "/v1/dir/people/\(dirQuery(id))", .obj(["companyId": cid.map { .str($0) } ?? .null]))
            person = DirPerson(r["person"])
            model.toast = cid == nil ? "会社なしにしました" : "会社を変えました"
        } catch { model.toast = error.localizedDescription }
    }
}

// MARK: - 選ぶ（探す＋おすすめ）

struct PickRow: Identifiable, Hashable {
    var id: String, name: String, sub: String, reason: String?
    init(company c: DirCompany, reason: String? = nil) {
        id = c.id; name = c.name; self.reason = reason
        sub = [c.domains.first, "人 \(c.people)・会議 \(c.meetings)"].compactMap { $0 }.joined(separator: "　")
    }
    init(person p: DirPerson, reason: String? = nil) {
        id = p.id; name = p.name; self.reason = reason
        sub = [p.emails.first, p.companyName].compactMap { $0 }.joined(separator: "　")
    }
}

/// 会社のおすすめ（メールのドメイン・その人の会議の相手）。読めないときは空
func suggestCompanies(_ model: AppModel, personId: String?, emails: [String]) async -> [PickRow] {
    var body: [String: JSON] = ["emails": .arr(emails.prefix(20).map { .str($0) })]
    if let personId { body["personId"] = .str(personId) }
    guard let r = try? await model.dir("POST", "/v1/dir/company-suggestions", .obj(body)) else { return [] }
    return r["suggestions"].array.map { PickRow(company: DirCompany($0["company"]), reason: $0["reason"].string) }
}

struct DirPickerSheet: View {
    enum Kind { case company, person }
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var kind: Kind
    var title: String
    var exclude: Set<String> = []
    var allowNone = false
    var suggest: (() async -> [PickRow])?
    /// nil は「なし」を選んだとき
    var onPick: (PickRow?) -> Void

    @State private var q = ""
    @State private var rows: [PickRow] = []
    @State private var more = 0
    @State private var loaded = false
    private let limit = 20

    var body: some View {
        NavigationStack {
            List {
                let query = q.trimmingCharacters(in: .whitespaces)
                Section {
                    ForEach(rows) { r in
                        Button { onPick(r); dismiss() } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(r.name).foregroundStyle(.primary)
                                if let reason = r.reason { Text(reason).font(.caption).foregroundStyle(Color("AccentColor")) }
                                if !r.sub.isEmpty { Text(r.sub).font(.caption).foregroundStyle(.secondary) }
                            }
                        }
                    }
                    if loaded && rows.isEmpty {
                        Text(query.isEmpty ? "名前を打つと探せます。" : "「\(query)」に合う\(kind == .company ? "会社" : "人")はありません。")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                } header: {
                    if query.isEmpty && !rows.isEmpty { Text("おすすめ") }
                } footer: {
                    if more > 0 { Text("ほか \(more) 件。もう少し打って絞り込んでください。") }
                }
                if allowNone {
                    Section { Button("（なし）にする", role: .destructive) { onPick(nil); dismiss() } }
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $q, placement: .navigationBarDrawer(displayMode: .always), prompt: kind == .company ? "会社名・ドメインで探す" : "名前・メールで探す")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("やめる") { dismiss() } } }
            .task(id: q) {
                if loaded { try? await Task.sleep(nanoseconds: 200_000_000) }
                if Task.isCancelled { return }
                await search()
            }
        }
    }

    private func search() async {
        let query = q.trimmingCharacters(in: .whitespaces)
        if query.isEmpty {
            rows = (await suggest?() ?? []).filter { !exclude.contains($0.id) }
            more = 0
        } else {
            do {
                if kind == .company {
                    let r = try await model.searchCompanies(query, limit: limit + exclude.count)
                    rows = r.list.map { PickRow(company: $0) }.filter { !exclude.contains($0.id) }.prefix(limit).map { $0 }
                    more = max(0, r.total - r.list.count)
                } else {
                    let r = try await model.searchPeople(query, limit: limit + exclude.count)
                    rows = r.list.map { PickRow(person: $0) }.filter { !exclude.contains($0.id) }.prefix(limit).map { $0 }
                    more = max(0, r.total - r.list.count)
                }
            } catch {
                if (error as? CancellationError) == nil { model.toast = error.localizedDescription }
            }
        }
        loaded = true
    }
}

// MARK: - 会議の詳細の「会社・人」

struct MeetingLinksSection: View {
    @Environment(AppModel.self) private var model
    var id: String
    @State private var companies: [DirCompany] = []
    @State private var people: [DirPerson] = []
    @State private var unresolved: [String] = []
    /// nil は読んでいるところ。false は読めない（ログインしていない・サーバーにまだない会議）ので出さない
    @State private var ok: Bool?
    @State private var picking: PickingKind?

    var body: some View {
        // Group や Section に付けた .task・.sheet は中の行ごとに付いてしまう（同じシートを何枚も出そうとして開かない）。
        // なので、読むのは「読んでいます」の行、シートは「人を付ける」の行の 1 つだけに付ける
        if ok == nil {
            Section("会社・人") {
                ProgressView().frame(maxWidth: .infinity).task(id: id) { await load() }
            }
        } else if ok == true {
            Section("会社・人") {
                ForEach(companies) { c in
                    NavigationLink { CompanyDetailView(id: c.id) } label: {
                        Label(c.name, systemImage: "building.2")
                    }
                    .swipeActions { Button("外す", role: .destructive) { Task { await change(company: c.id, remove: true) } } }
                }
                ForEach(people) { p in
                    NavigationLink { PersonDetailView(id: p.id) } label: {
                        Label { Text(p.name) + Text(p.companyName.map { "　\($0)" } ?? "").font(.caption).foregroundColor(.secondary) } icon: { Image(systemName: "person") }
                    }
                    .swipeActions { Button("外す", role: .destructive) { Task { await change(person: p.id, remove: true) } } }
                }
                if !unresolved.isEmpty {
                    Text("未整理：\(unresolved.joined(separator: "、"))（メールアドレスがないので、まだだれにもつないでいません）")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Button { picking = PickingKind(kind: .company) } label: { Label("会社を付ける", systemImage: "plus") }
                Button { picking = PickingKind(kind: .person) } label: { Label("人を付ける", systemImage: "plus") }
                    .sheet(item: $picking) { p in
                        if p.kind == .company {
                            DirPickerSheet(kind: .company, title: "会社を付ける", exclude: Set(companies.map(\.id)), suggest: {
                                await suggestCompanies(model, personId: nil, emails: Array(Set(people.flatMap(\.emails))))
                            }) { r in if let r { Task { await change(company: r.id, remove: false) } } }
                        } else {
                            DirPickerSheet(kind: .person, title: "人を付ける", exclude: Set(people.map(\.id)), suggest: { await suggestPeople() }) { r in
                                if let r { Task { await change(person: r.id, remove: false) } }
                            }
                        }
                    }
            }
        }
    }

    private struct PickingKind: Identifiable { var kind: DirPickerSheet.Kind; var id: String { kind == .company ? "c" : "p" } }

    private func apply(_ r: JSON) {
        companies = r["companies"].array.map(DirCompany.init)
        people = r["people"].array.map(DirPerson.init)
        unresolved = r["unresolved"].array.compactMap { $0["name"].string }
        ok = true
    }

    private func load() async {
        guard let r = try? await model.dir("GET", "/v1/dir/meetings/\(dirQuery(id))") else { ok = false; return }
        apply(r)
    }

    private func change(company: String? = nil, person: String? = nil, remove: Bool) async {
        var body: [String: JSON] = [:]
        if let company { body["companyIds"] = .arr([.str(company)]) }
        if let person { body["personIds"] = .arr([.str(person)]) }
        do { apply(try await model.dir(remove ? "DELETE" : "POST", "/v1/dir/meetings/\(dirQuery(id))/links", .obj(body))) }
        catch { model.toast = error.localizedDescription }
    }

    /// 「未整理」の名前と同じ名前の人
    private func suggestPeople() async -> [PickRow] {
        var out: [PickRow] = []
        for name in unresolved.prefix(5) {
            guard let r = try? await model.searchPeople(name, limit: 3) else { continue }
            for p in r.list where !out.contains(where: { $0.id == p.id }) { out.append(PickRow(person: p, reason: "未整理の「\(name)」")) }
        }
        return Array(out.prefix(5))
    }
}
