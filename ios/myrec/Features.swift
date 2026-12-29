import Foundation

// Mac アプリ・ブラウザ版と同じ機能を iPhone でも使う（CONTRACTS.md 17.6・17.12・17.14・17.15・17.17・17.18）。
// どれもサーバーの窓口を呼ぶだけで、AI（Claude）と Google への通信はサーバーが受け持つ。

/// AI に渡すメモ：前提・議題と自分用のメモ（Mac の ai_notes と同じ形）
/// 17.37 会議の資料のうち「AI に渡す」もの（サーバーが置き場から読んで AI に添える）
func aiPrepFiles(_ doc: JSON) -> JSON {
    .arr(doc["prep"]["files"].array.filter { $0["ai"].bool != false && $0["id"].string != nil }.map { .obj(["id": $0["id"], "name": $0["name"]]) })
}

func aiNotes(_ doc: JSON) -> JSON {
    func t(_ v: JSON) -> String { (v.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    let agenda = t(doc["prep"]["agenda"]), premises = t(doc["prep"]["premises"]), notes = t(doc["notes"])
    var parts: [String] = []
    if !agenda.isEmpty {
        let items = agenda.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            .map { "- " + $0.trimmingCharacters(in: CharacterSet(charactersIn: "-・* ")) }
        parts.append("【この会議の議題（会議の前に利用者が決めたもの。論点の出発点にする。まだ話していなければ「未着手」として扱う）】\n" + items.joined(separator: "\n"))
    }
    if !premises.isEmpty { parts.append("【前提条件（利用者が myrec に伝えた背景・決まっていること・制約。字幕には出てこないことがある。整理と判断の前提にする）】\n" + premises) }
    if !notes.isEmpty { parts.append(parts.isEmpty ? notes : "【利用者のメモ】\n" + notes) }
    return parts.isEmpty ? .null : .str(parts.joined(separator: "\n\n"))
}

var tzOffsetMin: Int { TimeZone.current.secondsFromGMT() / 60 }

/// Google カレンダーの予定（サーバーの /v1/google/events の形）
struct GEvent: Identifiable, Equatable, Hashable {
    var id: String
    var calendarId: String
    var title: String
    var start: Date
    var end: Date
    var allDay: Bool
    var location: String
    var notes: String
    var url: String?
    var attendees: [Attendee]
    var organizerIsSelf: Bool
    var recurring: Bool
    var writable: Bool
    var htmlLink: String?
    var myResponse: String?
    var uid: String?
    var alsoIn: [String] = []

    struct Attendee: Hashable {
        var name: String
        var email: String?
        var response: String?
        var isSelf: Bool
        var organizer: Bool
    }

    init?(_ j: JSON) {
        guard let id = j["id"].string, let cal = j["calendarId"].string else { return nil }
        let all = j["allDay"].bool ?? false
        func date(_ s: String?) -> Date? {
            guard let s else { return nil }
            if all, s.count >= 10 {
                // 終日は「この端末の日付」の 0 時
                let f = DateFormatter()
                f.dateFormat = "yyyy-MM-dd"
                f.timeZone = .current
                return f.date(from: String(s.prefix(10)))
            }
            return parseIso(s)
        }
        guard let st = date(j["start"].string), let en = date(j["end"].string) else { return nil }
        self.id = id
        calendarId = cal
        title = j["title"].string ?? ""
        start = st
        end = en
        allDay = all
        location = j["location"].string ?? ""
        notes = j["notes"].string ?? ""
        url = j["url"].string
        attendees = j["attendees"].array.map { a in
            Attendee(name: a["name"].string ?? "", email: a["email"].string, response: a["response"].string, isSelf: a["self"].bool ?? false, organizer: a["organizer"].bool ?? false)
        }
        organizerIsSelf = j["organizerIsSelf"].bool ?? true
        recurring = j["recurring"].bool ?? false
        writable = j["writable"].bool ?? false
        htmlLink = j["htmlLink"].string
        myResponse = j["myResponse"].string
        uid = j["uid"].string
    }

    /// 予定と記録の結び付け（17.18）に書く形
    var link: JSON {
        .obj(["id": .str(id), "uid": .from(uid), "calendarId": .str(calendarId), "title": .str(title), "start": .str(nowIso(start)), "end": .str(nowIso(end))])
    }
}

struct GCalendar: Identifiable, Hashable {
    var id: String
    var title: String
    var color: String
    var account: String
    var writable: Bool
    var primary: Bool
}

let rsvpLabel: [String: String] = ["accepted": "参加", "tentative": "未定", "declined": "不参加", "needsAction": "未回答"]

extension AppModel {
    // ---------------------------------------------------------------- AI に聞く（すべての会議。17.12）

    func askAll(_ question: String, history: [(String, String)]) async throws -> JSON {
        guard let api else { throw AppError(message: "ログインしてください") }
        let body: JSON = .obj([
            "question": .str(question),
            "history": .arr(history.suffix(6).map { .obj(["q": .str($0.0), "a": .str($0.1)]) }),
            "tzOffsetMin": .num(Double(tzOffsetMin)),
        ])
        do {
            return try await api.send("POST", "/v1/ask-all", json: body, timeout: 400)
        } catch let e as APIError where e.status == 404 {
            throw AppError(message: "サーバーが古いため、質問できません")
        }
    }

    // ---------------------------------------------------------------- 会議に質問する（17.6）

    private func ask(_ d: MeetingDoc, _ question: String, memo: Bool) async throws -> (answer: String, model: JSON) {
        guard let api else { throw AppError(message: "ログインしてください") }
        var body: JSON = .obj([
            "title": .str(d.title), "language": .str(language), "startedAt": d.json["meeting"]["startedAt"], "tzOffsetMin": .num(Double(tzOffsetMin)),
            "utterances": .arr(d.visibleUtterances.filter { !$0.text.isEmpty }.map { u in
                .obj(["ms": .num(Double(u.startMs)), "speaker": .str(u.speakerLabel), "text": .str(u.text)])
            }),
            "participants": d.json["participants"].isNull ? .arr([]) : d.json["participants"],
            "organizer": d.json["organizer"], "notes": aiNotes(d.json), "prepFiles": aiPrepFiles(d.json), "summary": d.json["summary"],
            "question": .str(question), "history": .arr(memo ? [] : d.json["qa"].array.map { .obj(["q": $0["q"], "a": $0["a"]]) }),
        ])
        if memo { body["memo"] = .bool(true) }
        let r = try await api.send("POST", "/v1/ask", json: body, timeout: 180)
        return ((r["answer"].string ?? "").trimmingCharacters(in: .whitespacesAndNewlines), r["model"])
    }

    func askMeeting(_ id: String, question q: String) async throws {
        guard let d = doc(id) else { throw AppError(message: "会議が見つかりません") }
        let r = try await ask(d, q, memo: false)
        let item: JSON = .obj(["id": .str(ulid(now: Date())), "q": .str(q), "a": .str(r.answer), "at": .str(nowIso()), "model": r.model])
        mutate(id, pushAfter: 0.3) { m in
            var a = m.json["qa"].array
            a.append(item)
            m.json["qa"] = .arr(a)
        }
    }

    /// 17.88 メモの下書きを書かせる（Markdown）。質問の記録には残さない
    func draftMemo(_ id: String, _ instruction: String) async throws -> String {
        guard let d = doc(id) else { throw AppError(message: "会議が見つかりません") }
        let t = try await ask(d, instruction, memo: true).answer
        if t.isEmpty { throw AppError(message: "メモを書けませんでした。もう一度試してください") }
        return t
    }

    func setNotes(_ id: String, _ text: String) { mutate(id, pushAfter: 1.5) { $0.json["notes"] = .str(text) } }

    /// 17.91 画像を 1 枚消す。クラウドから消せたときだけ、一覧から外す
    func deleteCapture(_ id: String, file: String) async throws {
        guard let api else { throw AppError(message: "ログインしてください") }
        _ = try await api.send("DELETE", "/v1/files/meetings/\(id)/\(file)")
        mutate(id, pushAfter: 0.3) { m in m.json["captures"] = .arr(m.json["captures"].array.filter { $0["file"].string != file }) }
    }

    // ---------------------------------------------------------------- 前提・議題（17.15）

    func setPrep(_ id: String, agenda: String, premises: String) {
        // 17.37 資料の一覧（files）は残す
        mutate(id, pushAfter: 1.5) { m in m.json["prep"] = .obj(["agenda": .str(agenda), "premises": .str(premises), "files": m.json["prep"]["files"].isNull ? .arr([]) : m.json["prep"]["files"]]) }
    }

    /// 17.37 会議の資料の「AI に渡す」を切り替える
    func setPrepFileAi(_ id: String, fileId: String, ai: Bool) {
        mutate(id, pushAfter: 0.5) { m in
            let files = m.json["prep"]["files"].array.map { f -> JSON in
                guard f["id"].string == fileId else { return f }
                var g = f
                g["ai"] = .bool(ai)
                return g
            }
            m.json["prep"]["files"] = .arr(files)
        }
    }

    // ---------------------------------------------------------------- 17.37 予定の議題・前提と資料（サーバー）

    private func prepQuery(_ keys: [String]) -> String {
        keys.map { "key=" + ($0.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? $0) }.joined(separator: "&")
    }

    func eventPrep(keys: [String]) async throws -> JSON {
        guard let api else { throw AppError(message: "ログインしてください") }
        return try await api.send("GET", "/v1/event-prep?\(prepQuery(keys))")
    }

    func saveEventPrep(key: String, agenda: String, premises: String, start: String) async throws -> JSON {
        guard let api else { throw AppError(message: "ログインしてください") }
        return try await api.send("PUT", "/v1/event-prep?\(prepQuery([key]))", json: .obj(["agenda": .str(agenda), "premises": .str(premises), "start": .str(start)]))
    }

    func addEventPrepFile(key: String, name: String, data: Data) async throws -> [JSON] {
        guard let api else { throw AppError(message: "ログインしてください") }
        let n = name.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "file"
        let r = try await api.send("POST", "/v1/event-prep/files?\(prepQuery([key]))&name=\(n)", data: data, contentType: "application/octet-stream", timeout: 180)
        return r["prep"]["files"].array
    }

    func setEventPrepFileAi(key: String, fileId: String, ai: Bool) async throws -> [JSON] {
        guard let api else { throw AppError(message: "ログインしてください") }
        return try await api.send("PATCH", "/v1/event-prep/files/\(fileId)?\(prepQuery([key]))", json: .obj(["ai": .bool(ai)]))["files"].array
    }

    func removeEventPrepFile(key: String, fileId: String) async throws -> [JSON] {
        guard let api else { throw AppError(message: "ログインしてください") }
        return try await api.send("DELETE", "/v1/event-prep/files/\(fileId)?\(prepQuery([key]))")["files"].array
    }

    /// 17.37 資料を開く URL（期限つき）
    func prepFileURL(_ fileId: String) async throws -> URL {
        guard let api else { throw AppError(message: "ログインしてください") }
        let r = try await api.send("POST", "/v1/prep-files/\(fileId)/url")
        guard let path = r["url"].string, let u = URL(string: serverURL.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + path) else { throw AppError(message: "資料を開けませんでした") }
        return u
    }

    // ---------------------------------------------------------------- 聞き間違いを AI で直す（17.14）

    /// 正しい言葉を単語登録に足し、AI が見つけた聞き間違いを字幕で直す。直した数を返す
    func fixTerms(_ id: String, term raw: String) async throws -> Int {
        guard let api, let d = doc(id) else { throw AppError(message: "ログインしてください") }
        let term = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { throw AppError(message: "登録する言葉を入れてください") }
        if !vocabulary.contains(term) { try await saveVocabulary(vocabulary + [term]) }
        let utts = d.visibleUtterances.filter { !$0.text.isEmpty }
        let body: JSON = .obj([
            "terms": .arr(vocabulary.map { .str($0) }),
            "utterances": .arr(utts.prefix(600).map { .obj(["id": .str($0.id), "text": .str($0.text)]) }),
            "learned": .arr([]),
        ])
        let r = try await api.send("POST", "/v1/term-fix", json: body, timeout: 180)
        var n = 0
        mutate(id, pushAfter: 0.5) { m in
            for f in r["fixes"].array {
                guard let uid = f["id"].string, let from = f["from"].string, let to = f["to"].string,
                      let u = m.utterances.first(where: { $0.id == uid }), u.text.contains(from) else { continue }
                m.editUtterance(id: uid, text: u.text.replacingOccurrences(of: from, with: to))
                n += 1
            }
        }
        return n
    }

    // ---------------------------------------------------------------- キャプチャの画像（17.8）

    func fileURL(_ meetingId: String, file: String) async throws -> URL {
        guard let api else { throw AppError(message: "ログインしてください") }
        let r = try await api.send("POST", "/v1/files-sign", json: .obj(["key": .str("meetings/\(meetingId)/\(file)")]))
        guard let u = r["url"].string, let url = URL(string: u.hasPrefix("http") ? u : api.url(u).absoluteString) else { throw AppError(message: "画像の場所を受け取れませんでした") }
        return url
    }

    // ---------------------------------------------------------------- Google カレンダー（17.17）

    func googleAccounts() async throws -> (accounts: [(id: String, email: String, broken: Bool)], configured: Bool) {
        AppModel.parseGoogleAccounts(try await googleAccountsRaw())
    }
    func googleAccountsRaw() async throws -> JSON {
        guard let api else { throw AppError(message: "ログインしてください") }
        return try await api.send("GET", "/v1/google/accounts")
    }
    static func parseGoogleAccounts(_ r: JSON) -> (accounts: [(id: String, email: String, broken: Bool)], configured: Bool) {
        (r["accounts"].array.compactMap { a in a["id"].string.map { ($0, a["email"].string ?? "", !(a["broken"].isNull)) } }, r["configured"].bool ?? false)
    }

    func googleConnectURL() async throws -> URL {
        guard let api else { throw AppError(message: "ログインしてください") }
        let r = try await api.send("POST", "/v1/google/connect", json: .obj([:]))
        guard let s = r["url"].string, s.hasPrefix("https://accounts.google.com/"), let u = URL(string: s) else { throw AppError(message: "つなぐページの URL を受け取れませんでした") }
        return u
    }

    func googleCalendars() async throws -> [GCalendar] {
        AppModel.parseGoogleCalendars(try await googleCalendarsRaw())
    }
    func googleCalendarsRaw() async throws -> JSON {
        guard let api else { throw AppError(message: "ログインしてください") }
        return try await api.send("GET", "/v1/google/calendars")
    }
    static func parseGoogleCalendars(_ r: JSON) -> [GCalendar] {
        r["calendars"].array.compactMap { c in
            guard let id = c["id"].string else { return nil }
            return GCalendar(id: id, title: c["title"].string ?? "", color: c["color"].string ?? "#8a8f98", account: c["account"].string ?? "", writable: c["writable"].bool ?? false, primary: c["default"].bool ?? false)
        }
    }

    /// 期間の予定。同じ予定（参加者それぞれのカレンダーにある会議）は 1 つにまとめる
    func googleEvents(from: Date, to: Date, calendars: [GCalendar]) async throws -> [GEvent] {
        AppModel.mergeGoogleEvents(try await googleEventsRaw(from: from, to: to), calendars: calendars)
    }
    func googleEventsRaw(from: Date, to: Date) async throws -> JSON {
        guard let api else { throw AppError(message: "ログインしてください") }
        let q = "start=\(nowIso(from).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")&end=\(nowIso(to).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")"
        return try await api.send("GET", "/v1/google/events?\(q)", timeout: 60)
    }
    /// 同じ予定が複数のカレンダーにあるときは 1 つにまとめる（自分が主催・書ける・主のカレンダーの順に選ぶ）
    static func mergeGoogleEvents(_ r: JSON, calendars: [GCalendar]) -> [GEvent] {
        let cal = Dictionary(uniqueKeysWithValues: calendars.map { ($0.id, $0) })
        var byKey: [String: [GEvent]] = [:]
        var order: [String] = []
        for e in r["events"].array.compactMap(GEvent.init) {
            let k = "\(e.uid ?? e.title)|\(e.start.timeIntervalSince1970)|\(e.end.timeIntervalSince1970)"
            if byKey[k] == nil { order.append(k) }
            byKey[k, default: []].append(e)
        }
        return order.compactMap { k -> GEvent? in
            guard let g = byKey[k], var best = g.max(by: { googleScore($0, cal) < googleScore($1, cal) }) else { return nil }
            best.alsoIn = g.filter { $0.id != best.id }.compactMap { cal[$0.calendarId].map { "\($0.account)・\($0.title)" } }
            return best
        }.sorted { $0.start < $1.start }
    }

    private static func googleScore(_ e: GEvent, _ cal: [String: GCalendar]) -> Int {
        (e.organizerIsSelf ? 4 : 0) + (e.writable ? 2 : 0) + ((cal[e.calendarId]?.primary ?? false) ? 1 : 0)
    }

    func rsvp(_ eventId: String, _ response: String) async throws {
        guard let api else { throw AppError(message: "ログインしてください") }
        try await api.send("POST", "/v1/google/rsvp", json: .obj(["id": .str(eventId), "response": .str(response)]))
    }

    /// 予定に結び付いた記録（予定から始めた・あとから紐付けた。なければ予定の時間の中で始めた記録）。
    /// 一覧の順（新しい順）で最初に当たるものを返す。表（calendarLinks）を引くので、予定がいくつあっても軽い
    func meetingFor(_ e: GEvent) -> MeetingDoc? {
        let ms = meetings
        guard let i = calendarLinks.index(for: e), i < ms.count else { return nil }
        return ms[i]
    }

    /// 予定から始めるとき会議に入れるもの：予定との結び付け・参加者
    func eventExtra(_ e: GEvent) -> [String: JSON] {
        let people = e.attendees.filter { !$0.isSelf }.map { JSON.obj(["name": .str($0.name.isEmpty ? ($0.email ?? "") : $0.name), "email": .from($0.email)]) }
        return ["calendarEvent": e.link, "participants": .arr(people)]
    }
}

/// 予定と記録の結び付きの表（会議の一覧の何番目か）
struct CalendarLinks {
    var byUid: [String: Int] = [:]
    var byId: [String: Int] = [:]
    /// 予定と結び付いていない記録（始めた時刻の早い順）
    var free: [(at: Date, i: Int)] = []

    init() {}
    /// ms は一覧の順（新しい順）。starts はそれぞれの始めた時刻（読み直さないよう、一覧の行から渡す）
    init(_ ms: [MeetingDoc], starts: [Date]) {
        for (i, d) in ms.enumerated() {
            let ev = d.json["calendarEvent"]
            if ev.isNull { free.append((starts[i], i)); continue }
            if ev["detached"].bool == true { continue }
            if let u = ev["uid"].string, byUid[u] == nil { byUid[u] = i }
            if let id = ev["id"].string, byId[id] == nil { byId[id] = i }
        }
        free.sort { $0.at < $1.at }
    }

    func index(for e: GEvent) -> Int? {
        let linked = [e.uid.flatMap { byUid[$0] }, byId[e.id]].compactMap { $0 }.min()
        if let linked { return linked }
        if e.allDay { return nil }
        // 予定の 10 分前から終わりまでに始めた記録。いちばん新しいもの（一覧で上のもの）
        let from = e.start.addingTimeInterval(-600)
        var lo = 0, hi = free.count
        while lo < hi { let m = (lo + hi) / 2; if free[m].at < from { lo = m + 1 } else { hi = m } }
        var best: Int?
        var k = lo
        while k < free.count, free[k].at < e.end { best = min(best ?? .max, free[k].i); k += 1 }
        return best
    }
}

/// 17.49 カレンダーの読み込み：週ごとの返事をそのまま端末に置く（次に開いたとき、まずこれを出してから新しくする）。
/// ユーザーごとのファイル。Caches なので、端末の空きが減れば OS が消してよい
struct GCalCache: Codable {
    var accounts: JSON = .null
    var calendars: JSON = .null
    var weeks: [String: JSON] = [:]  // 週の月曜（yyyy-MM-dd）→ /v1/google/events の返事

    static func url(_ userId: String) -> URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("gcal-\(userId.isEmpty ? "_" : userId).json")
    }
    static func load(_ userId: String) -> GCalCache? {
        guard let d = try? Data(contentsOf: url(userId)) else { return nil }
        return try? JSONDecoder().decode(GCalCache.self, from: d)
    }
    func save(_ userId: String) {
        if let d = try? JSONEncoder().encode(self) { try? d.write(to: GCalCache.url(userId), options: .atomic) }
    }
    /// 書くのは裏で、1 本に並べて（画面を止めない・古い分で上書きしない）
    private static let writer = DispatchQueue(label: "gcal-cache", qos: .utility)
    func saveInBackground(_ userId: String) {
        let c = self
        GCalCache.writer.async { c.save(userId) }
    }
    static func key(_ monday: Date) -> String {
        let f = DateFormatter(); f.calendar = Calendar(identifier: .gregorian); f.dateFormat = "yyyy-MM-dd"; f.timeZone = .current
        return f.string(from: monday)
    }
}
