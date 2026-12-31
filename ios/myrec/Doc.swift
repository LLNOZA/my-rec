import Foundation

/// 発言（画面に出す形）
struct Utterance: Identifiable, Equatable {
    var id: String
    var speaker: String
    var speakerName: String?
    var startMs: Int
    var endMs: Int
    var text: String
    var engine: String
    var revision: Int
    var hidden: Bool

    var speakerLabel: String { speakerName ?? (speaker == "me" ? "自分" : "相手") }
}

/// 要約の 1 項目（根拠の時刻つき）
struct SummaryLine: Identifiable, Equatable {
    var id: Int
    var text: String
    var ms: Int?
    var who: String?
}

/// myrec が作った要約（CONTRACTS.md 15章）
struct MeetingSummary: Equatable {
    var overview: String
    var decisions: [SummaryLine]
    var issues: [SummaryLine]
    var todos: [SummaryLine]
    var generatedAt: Date?
    var truncated: Bool
    /// 17.85 宿題だけを手で書いた入れ物。要約があるとは数えない
    var manual: Bool

    init?(_ j: JSON) {
        guard let o = j["overview"].string else { return nil }
        func lines(_ a: [JSON]) -> [SummaryLine] {
            a.enumerated().compactMap { i, x in
                guard let t = x["text"].string else { return nil }
                let who = [x["owner"].string, x["due"].string].compactMap { $0 }.joined(separator: "・")
                return SummaryLine(id: i, text: t, ms: x["ms"].int, who: who.isEmpty ? nil : who)
            }
        }
        overview = o
        decisions = lines(j["decisions"].array)
        issues = lines(j["issues"].array)
        todos = lines(j["todos"].array)
        generatedAt = parseIso(j["generatedAt"].string)
        truncated = j["truncated"].bool ?? false
        manual = j["manual"].bool ?? false
    }
}

/// 印（会議の開始からの ms と、その時の発言）
struct Highlight: Identifiable, Equatable {
    var id: Int
    var ms: Int
    var text: String?
}

/// 会議の文書（CONTRACTS.md 7.2 の MeetingDoc v1）。中身は JSON のまま持ち、読むときだけ型にする
struct MeetingDoc: Equatable {
    var json: JSON

    static func new(id: String, title: String, meetingUrl: String?, startedAt: Date) -> MeetingDoc {
        MeetingDoc(json: .obj([
            "v": .num(1),
            "meeting": .obj([
                "id": .str(id), "title": .str(title), "meetingUrl": .from(meetingUrl),
                "startedAt": .str(nowIso(startedAt)), "endedAt": .null, "status": .str("active"),
            ]),
            "runs": .arr([]), "utterances": .arr([]), "revisions": .arr([]), "gaps": .arr([]), "bot": .null,
        ]))
    }

    var id: String { json["meeting"]["id"].string ?? "" }
    var title: String {
        get { json["meeting"]["title"].string ?? "" }
        set { json["meeting"]["title"] = .str(newValue) }
    }
    var meetingUrl: String? { json["meeting"]["meetingUrl"].string }
    var startedAt: Date { parseIso(json["meeting"]["startedAt"].string) ?? .distantPast }
    var endedAt: Date? { parseIso(json["meeting"]["endedAt"].string) }
    var status: String { json["meeting"]["status"].string ?? "ended" }

    var utterances: [Utterance] {
        json["utterances"].array.compactMap { u in
            guard let id = u["id"].string else { return nil }
            return Utterance(
                id: id, speaker: u["speaker"].string ?? "browser", speakerName: u["speakerName"].string,
                startMs: u["startMs"].int ?? 0, endMs: u["endMs"].int ?? 0, text: u["text"].string ?? "",
                engine: u["engine"].string ?? "", revision: u["revision"].int ?? 0, hidden: !u["hiddenReason"].isNull)
        }.sorted { ($0.startMs, $0.id) < ($1.startMs, $1.id) }
    }
    var visibleUtterances: [Utterance] { utterances.filter { !$0.hidden } }

    var botStatus: String? { json["bot"]["status"].string }
    var botId: String? { json["bot"]["botId"].string }
    var botError: String? { json["bot"]["error"].string }
    var botActive: Bool {
        guard let s = botStatus else { return false }
        return !["done", "failed", "none"].contains(s)
    }

    /// 再生できる音声（クラウドに置いたファイル名）。対面の録音 → ボットの録音 → Mac の録音の順に探す
    var audioFile: String? {
        if let f = json["audio"]["file"].string { return f }
        if let f = json["bot"]["file"].string { return f }
        for r in json["runs"].array { for t in r["tracks"].array { if let f = t["file"].string { return f } } }
        return nil
    }

    /// 要約：myrec が作ったもの（時刻つき）があればそれ、なければ文だけの要約
    var summary: MeetingSummary? { MeetingSummary(json["summaryData"]).flatMap { $0.manual ? nil : $0 } }
    var summaryText: String? { json["summary"].string }
    var notes: String? { json["notes"].string.flatMap { $0.isEmpty ? nil : $0 } }
    var highlights: [Highlight] {
        json["highlights"].array.enumerated().compactMap { i, h in
            guard let ms = h["ms"].int else { return nil }
            return Highlight(id: i, ms: ms, text: h["text"].string)
        }
    }

    /// 印を付ける。直前の発言の文も残す
    mutating func addHighlight(ms: Int) {
        let last = visibleUtterances.last(where: { $0.startMs <= ms })?.text
        var a = json["highlights"].array
        a.append(.obj(["ms": .num(Double(ms)), "text": .from(last)]))
        json["highlights"] = .arr(a)
    }

    /// 語をまとめて置きかえる（発言ごとに手直しとして残す）。直した発言の数を返す
    @discardableResult
    mutating func replaceAll(_ find: String, with repl: String) -> Int {
        guard !find.isEmpty else { return 0 }
        var n = 0
        for u in visibleUtterances where u.text.contains(find) {
            let t = u.text.replacingOccurrences(of: find, with: repl).trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty, t != u.text {
                editUtterance(id: u.id, text: t)
                n += 1
            }
        }
        return n
    }

    /// 要約を作るためにサーバーへ送る中身
    func summaryRequest(language: String) -> JSON {
        .obj([
            "title": .str(title), "language": .str(language), "startedAt": json["meeting"]["startedAt"],
            "utterances": .arr(visibleUtterances.filter { !$0.text.isEmpty }.map { u in
                .obj(["ms": .num(Double(u.startMs)), "speaker": .str(u.speakerLabel), "text": .str(u.text)])
            }),
            "notes": json["notes"], "prepFiles": aiPrepFiles(json), "highlights": json["highlights"].isNull ? .arr([]) : json["highlights"],
            "keepTodos": json["summaryData"]["todos"],
        ])
    }

    /// 会議の長さ（分）
    var durationMin: Int? {
        if let e = endedAt { return max(0, Int(e.timeIntervalSince(startedAt) / 60)) }
        // 発言を全部並べ直さずに、いちばん遅い終わりを見る
        if let last = json["utterances"].array.compactMap({ $0["endMs"].int }).max() { return last / 60000 }
        return nil
    }

    func matches(_ q: String) -> Bool {
        let q = q.lowercased()
        if title.lowercased().contains(q) { return true }
        return json["utterances"].array.contains { ($0["text"].string ?? "").lowercased().contains(q) }
    }

    // ---- 変更 ----

    mutating func appendUtterance(id: String, startMs: Int, endMs: Int, text: String, engine: String) {
        var a = json["utterances"].array
        a.append(.obj([
            "id": .str(id), "speaker": .str("me"), "startMs": .num(Double(startMs)), "endMs": .num(Double(endMs)),
            "text": .str(text), "engine": .str(engine), "finalizedAt": .str(nowIso()), "revision": .num(0), "hiddenReason": .null,
        ]))
        json["utterances"] = .arr(a)
    }

    /// 手直し：版を 1 上げ、元の文を revisions に残す
    mutating func editUtterance(id: String, text: String) {
        var a = json["utterances"].array
        guard let i = a.firstIndex(where: { $0["id"].string == id }) else { return }
        let old = a[i]
        guard old["text"].string != text else { return }
        let rev = old["revision"].int ?? 0
        var revs = json["revisions"].array
        revs.append(.obj(["utteranceId": .str(id), "revision": .num(Double(rev)), "text": old["text"], "editedAt": .str(nowIso())]))
        a[i]["text"] = .str(text)
        a[i]["revision"] = .num(Double(rev + 1))
        json["utterances"] = .arr(a)
        json["revisions"] = .arr(revs)
    }

    mutating func end(at: Date = Date()) {
        json["meeting"]["status"] = .str("ended")
        json["meeting"]["endedAt"] = .str(nowIso(at))
    }

    /// この iPhone が録音していない会議を終える。開いたままの回があれば、録音していた端末が止まった会議とみなし、
    /// 回を停止済みにして、最後の字幕の終わり（なければ開始時刻）を会議の終わりにする。なければ今
    mutating func endFromElsewhere(now: Date = Date()) {
        let last = json["utterances"].array.compactMap { $0["endMs"].int }.max() ?? 0
        var abandoned = false
        let runs: [JSON] = json["runs"].array.map { r in
            guard !["stopped", "failed"].contains(r["status"].string ?? "stopped") else { return r }
            abandoned = true
            var r = r
            r["status"] = .str("stopped")
            r["stoppedMs"] = .num(Double(last))
            r["tracks"] = .arr(r["tracks"].array.map { t in
                var t = t
                t["status"] = .str("stopped")
                return t
            })
            return r
        }
        if abandoned { json["runs"] = .arr(runs) }
        end(at: abandoned ? startedAt.addingTimeInterval(Double(last) / 1000) : now)
    }

    mutating func updateRun(id: String, _ f: (inout JSON) -> Void) {
        var runs = json["runs"].array
        guard let i = runs.firstIndex(where: { $0["id"].string == id }) else { return }
        f(&runs[i])
        json["runs"] = .arr(runs)
    }

    /// 手元で変えた文書に、サーバーの新しい文書を合わせる（衝突したとき）。
    /// 発言は id ごとに版の大きい方（同じなら手元）。回・中断・手直しの履歴は足し合わせる。題名などは手元を残す
    static func merge(local: MeetingDoc, remote: MeetingDoc) -> MeetingDoc {
        var out = remote.json
        if case .obj(let lo) = local.json { for (k, v) in lo where !["utterances", "revisions", "runs", "gaps", "bot", "highlights"].contains(k) { out[k] = v } }

        var utts: [String: JSON] = [:]
        var order: [String] = []
        for u in remote.json["utterances"].array { if let id = u["id"].string { utts[id] = u; order.append(id) } }
        for u in local.json["utterances"].array {
            guard let id = u["id"].string else { continue }
            if let r = utts[id] {
                if (u["revision"].int ?? 0) >= (r["revision"].int ?? 0) { utts[id] = u }
            } else {
                utts[id] = u
                order.append(id)
            }
        }
        out["utterances"] = .arr(order.compactMap { utts[$0] })

        func union(_ key: String, id: (JSON) -> String) -> JSON {
            var seen: [String: JSON] = [:]
            var ord: [String] = []
            for x in remote.json[key].array + local.json[key].array {
                let k = id(x)
                if seen[k] == nil { ord.append(k) }
                seen[k] = x
            }
            return .arr(ord.compactMap { seen[$0] })
        }
        out["revisions"] = union("revisions") { "\($0["utteranceId"].string ?? "")#\($0["revision"].int ?? 0)" }
        out["runs"] = union("runs") { $0["id"].string ?? "" }
        out["gaps"] = union("gaps") { "\($0["startMs"].int ?? 0)-\($0["endMs"].int ?? 0)" }
        out["bot"] = local.json["bot"].isNull ? remote.json["bot"] : local.json["bot"]
        if !local.json["highlights"].isNull || !remote.json["highlights"].isNull {
            out["highlights"] = union("highlights") { "\($0["ms"].int ?? 0)" }
        }
        return MeetingDoc(json: out)
    }

    /// 書き出し（テキスト）
    func exportText() -> String {
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd HH:mm"
        var s = "\(title)\n\(df.string(from: startedAt))\n\n"
        for u in visibleUtterances { s += "[\(clock(u.startMs))] \(u.speakerLabel)：\(u.text)\n" }
        return s
    }
}

/// 会議の頭からの ms を 分:秒（1 時間を超えたら 時:分:秒）にする
func clock(_ ms: Int) -> String {
    let s = max(0, ms) / 1000
    return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60) : String(format: "%02d:%02d", s / 60, s % 60)
}
