import Foundation

// 17.85 「次にやること」の編集。Mac・ブラウザ版の app/ui/src/digest.ts と同じ決まり
// （置き場所は、議事メモがあれば minutes.data.todos、なければ summaryData.todos。文も同時に作り直す）

struct TodoItem: Identifiable, Equatable {
    var id: Int
    var text: String
    var owner: String
    var due: String
    var ms: Int?
    var done: Bool

    var who: String { [owner, due].filter { !$0.isEmpty }.joined(separator: "・") }
}

private func trim(_ s: String?) -> String { (s ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
private func who(_ t: JSON) -> String { [trim(t["owner"].string), trim(t["due"].string)].filter { !$0.isEmpty }.joined(separator: "・") }

extension MeetingDoc {
    var hasMinutes: Bool { !json["minutes"]["data"].isNull }
    private var todoJson: [JSON] { (hasMinutes ? json["minutes"]["data"]["todos"] : json["summaryData"]["todos"]).array }

    var todoItems: [TodoItem] {
        todoJson.enumerated().compactMap { i, t in
            guard let text = t["text"].string else { return nil }
            return TodoItem(id: i, text: text, owner: t["owner"].string ?? "", due: t["due"].string ?? "", ms: t["ms"].int, done: t["done"].bool ?? false)
        }
    }

    /// 直す（after が nil なら消す）。開いているあいだにほかの端末で変わっていたら、同じ文のものを探す。なければ何もしない
    mutating func setTodo(_ old: TodoItem, to after: TodoItem?) {
        changeTodos { a in
            let here = a.indices.contains(old.id) && a[old.id]["text"].string == old.text
            guard let i = here ? old.id : a.firstIndex(where: { $0["text"].string == old.text }) else { return }
            guard let t = after else { a.remove(at: i); return }
            a[i]["text"] = .str(t.text)
            a[i]["owner"] = .str(t.owner)
            a[i]["due"] = .str(t.due)
            a[i]["done"] = .bool(t.done)
            a[i]["touched"] = .bool(true)
        }
    }

    mutating func addTodo(_ text: String) {
        changeTodos { $0.append(.obj(["text": .str(text), "touched": .bool(true)])) }
    }

    private mutating func changeTodos(_ f: (inout [JSON]) -> Void) {
        let inMinutes = hasMinutes
        var a = todoJson
        f(&a)
        let next: [JSON] = a.compactMap { t in
            guard case .obj(var o) = t else { return nil }
            let text = trim(t["text"].string)
            guard !text.isEmpty else { return nil }
            o["text"] = .str(text)
            for k in ["owner", "due"] {
                let v = trim(t[k].string)
                o[k] = v.isEmpty && !inMinutes ? .null : .str(v)
            }
            if inMinutes { o.removeValue(forKey: "ms") } else { o["ms"] = t["ms"] }
            return .obj(o)
        }
        if inMinutes {
            json["minutes"]["data"]["todos"] = .arr(next)
            json["minutes"]["text"] = .str(minutesMarkdown(json["minutes"]["data"], old: json["minutes"]["text"].string ?? ""))
            return
        }
        if json["summaryData"].isNull {
            // 要約がまだない会議で、宿題だけを書くための入れ物。もとからある要約の文は触らない
            json["summaryData"] = .obj(["v": .num(1), "overview": .str(""), "decisions": .arr([]), "issues": .arr([]), "generatedAt": .str(nowIso()), "model": .str(""), "manual": .bool(true)])
        }
        json["summaryData"]["todos"] = .arr(next)
        if json["summaryData"]["manual"].bool != true { json["summary"] = .str(summaryPlain(json["summaryData"])) }
    }
}

/// 一覧・検索・MCP が読む要約の文（digest.ts の summaryPlain と同じ形）
func summaryPlain(_ s: JSON) -> String {
    func flag(_ x: JSON) -> String { x["tentative"].bool == true ? "（要確認）" : "" }
    func text(_ x: JSON) -> String { x["text"].string ?? "" }
    var parts = [s["overview"].string ?? ""]
    func sec(_ h: String, _ l: [String]) { if !l.isEmpty { parts.append("【\(h)】\n" + l.map { "・" + $0 }.joined(separator: "\n")) } }
    sec("決まったこと", s["decisions"].array.map { text($0) + flag($0) })
    sec("課題", s["issues"].array.map(text))
    sec("次にやること", s["todos"].array.map { (t: JSON) -> String in
        let w = who(t)
        return (t["done"].bool == true ? "（済み）" : "") + text(t) + (w.isEmpty ? "" : "（\(w)）") + flag(t)
    })
    return parts.joined(separator: "\n\n")
}

/// 議事メモの文（digest.ts の minutesMarkdown と同じ形）。題名と日時の行は、いまの文のものを残す
func minutesMarkdown(_ m: JSON, old: String) -> String {
    var head = old
    if let r = old.range(of: "\n## ") { head = String(old[..<r.lowerBound]) }
    while head.hasSuffix("\n") { head.removeLast() }
    var out = [head]
    func sec(_ h: String, _ body: String) { if !body.isEmpty { out.append("\n## \(h)\n\(body)") } }
    let status = ["decided": "決定", "discussing": "結論なし", "pending": "保留"]
    sec("目的", m["purpose"].string ?? "")
    sec("決定事項", m["decisions"].array.enumerated().map { (i, d) -> String in
        let at = d["at"].string ?? ""
        return "\(i + 1). \(d["text"].string ?? "")\(at.isEmpty ? "" : "（\(at)）")"
    }.joined(separator: "\n"))
    sec("宿題", m["todos"].array.map { (t: JSON) -> String in
        let w = who(t)
        return "- [\(t["done"].bool == true ? "x" : " ")] \(t["text"].string ?? "")\(w.isEmpty ? "" : "（\(w)）")"
    }.joined(separator: "\n"))
    sec("論点ごとの議論", m["topics"].array.enumerated().map { (i, t) -> String in
        "### \(i + 1). \(t["title"].string ?? "")【\(status[t["status"].string ?? ""] ?? "")】\n\(t["body"].string ?? "")"
    }.joined(separator: "\n\n"))
    sec("保留・次回", m["pending"].array.map { "- \($0.string ?? "")" }.joined(separator: "\n"))
    sec("次回", m["next"].string ?? "")
    return out.joined(separator: "\n")
}

/// メモの末尾に足す（17.88）。いまの文は変えない
func appendedNote(_ old: String, _ add: String) -> String {
    let base = String(old.reversed().drop(while: \.isWhitespace).reversed())
    let a = add.trimmingCharacters(in: .whitespacesAndNewlines)
    return base.isEmpty ? a : "\(base)\n\n\(a)"
}
