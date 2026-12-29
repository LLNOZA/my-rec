import Foundation

// 17.90 ほかの道具の文字起こしを読む。Mac・ブラウザ版の app/ui/src/importText.ts と同じ決まり（変えるときは両方）

struct ImportLine: Equatable {
    var startMs: Int
    var endMs: Int
    var text: String
    var speaker: String?
}

struct ParsedTranscript: Equatable {
    var lines: [ImportLine]
    /// 時刻が書いてあったか。なければ、話す速さから見当を付けた時刻
    var timed: Bool
    /// 「14:02:40」のような時計の時刻だったときの、会議の始まり（その日の 0 時からの ms。分まで）
    var clockStartMs: Int?
    var speakers: [String]
}

private struct Rx {
    let re: NSRegularExpression
    init(_ p: String, _ o: NSRegularExpression.Options = []) { re = try! NSRegularExpression(pattern: p, options: o) }
    /// 全体と、かっこごとの文字（なければ nil）
    func match(_ s: String) -> [String?]? {
        let ns = s as NSString
        guard let m = re.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return (0..<m.numberOfRanges).map { i in m.range(at: i).location == NSNotFound ? nil : ns.substring(with: m.range(at: i)) }
    }
    func has(_ s: String) -> Bool { match(s) != nil }
    func replace(_ s: String, _ to: String) -> String {
        re.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: (s as NSString).length), withTemplate: to)
    }
}

private let nameRx = Rx(#"^([^：:。、！？!?「」\n]{1,30}?)\s*[：:]\s*(\S[\s\S]*)$"#)
private let notSpeech = Rx(#"^(\*?（中断 .*）\*?|#{1,6}\s.*|- (日時|会議 URL|記録)：.*)$"#)
private let cueRx = Rx(#"^\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})"#)
private let voiceRx = Rx(#"<v(?:\.[^\s>]*)?\s+([^>]+)>"#)
private let tagRx = Rx(#"<[^>]*>"#)
private let time = #"[\[(（]?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?[\])）]?"#
private let headRx = Rx("^" + time + #"(?=\s|$|[^\d:：])\s*(.*)$"#)
private let tailRx = Rx(#"^([^。、！？!?]{1,40}?)\s+"# + time + "$")
private let asciiEnd = Rx(#"[\x21-\x7e]$"#)
private let asciiStart = Rx(#"^[\x21-\x7e]"#)
private let httpRx = Rx(#"^https?$"#, .caseInsensitive)
private let numberRx = Rx(#"^[\d\s.]+$"#)
private let leadRx = Rx(#"^[-–—・:：]\s*"#)
private let sentenceRx = Rx(#"[。、！？!?：:]"#)
private let day = 86_400_000

private func trim(_ s: String) -> String { s.trimmingCharacters(in: .whitespacesAndNewlines) }
private func num(_ s: String?) -> Int { Int(s ?? "") ?? 0 }
private func hms(_ h: String?, _ m: String?, _ s: String?) -> Int {
    let sec: Int = num(h) * 3600 + num(m) * 60 + num(s)
    return sec * 1000
}
/// 行をつなぐ。英単語どうしのときだけ空ける
private func join(_ a: String, _ b: String) -> String {
    if a.isEmpty { return b }
    if b.isEmpty { return a }
    return asciiEnd.has(a) && asciiStart.has(b) ? "\(a) \(b)" : a + b
}
/// 話すのにかかる長さの見当（1 秒に 7 文字ほど）
private func guess(_ t: String) -> Int { max(1500, t.unicodeScalars.count * 150) }

private func splitName(_ text: String) -> (String, String)? {
    guard let m = nameRx.match(text), let n = m[1], let body = m[2], !httpRx.has(n), !numberRx.has(n) else { return nil }
    return (trim(n), trim(body))
}

private func cues(_ rows: [String]) -> [ImportLine] {
    func ms(_ s: String?) -> Int { Int((s ?? "").padding(toLength: 3, withPad: "0", startingAt: 0)) ?? 0 }
    var out: [ImportLine] = []
    var i = 0
    while i < rows.count {
        guard let m = cueRx.match(rows[i]) else { i += 1; continue }
        let start = hms(m[1], m[2], m[3]) + ms(m[4]), end = hms(m[5], m[6], m[7]) + ms(m[8])
        var text = ""
        var speaker: String?
        i += 1
        while i < rows.count, !trim(rows[i]).isEmpty, !cueRx.has(rows[i]) {
            if speaker == nil, let v = voiceRx.match(rows[i])?[1] { speaker = trim(v) }
            text = join(text, trim(tagRx.replace(rows[i], "")))
            i += 1
        }
        guard !text.isEmpty else { continue }
        for (a, b) in [("&lt;", "<"), ("&gt;", ">"), ("&nbsp;", " "), ("&amp;", "&")] { text = text.replacingOccurrences(of: a, with: b) }
        out.append(ImportLine(startMs: start, endMs: max(end, start + 1), text: text, speaker: speaker))
    }
    return out
}

private struct Stamped {
    var ms: Int
    var two: Bool
    var name: String?
    var text: String
}

private func stamped(_ rows: [String]) -> [Stamped] {
    let clean = rows.map { trim($0.replacingOccurrences(of: "**", with: "")) }
    func at(_ h: String?, _ m: String?, _ s: String?) -> (Int, Bool) { s == nil ? (hms(nil, h, m), true) : (hms(h, m, s), false) }
    var out: [Stamped] = []
    for (i, row) in clean.enumerated() {
        if row.isEmpty || notSpeech.has(row) { continue }
        if let h = headRx.match(row) {
            let rest = leadRx.replace(h[4] ?? "", "")
            let (ms, two) = at(h[1], h[2], h[3])
            // 「00:12 山田」の次の行が本文：短くて句読点がなく、次の行に時刻がない
            let next = i + 1 < clean.count ? clean[i + 1] : ""
            let nameOnly = !rest.isEmpty && rest.unicodeScalars.count <= 30 && !sentenceRx.has(rest) && !next.isEmpty && !headRx.has(next) && !tailRx.has(next) && !notSpeech.has(next)
            out.append(Stamped(ms: ms, two: two, name: nameOnly ? rest : nil, text: nameOnly ? "" : rest))
        } else if let t = tailRx.match(row) {
            let (ms, two) = at(t[2], t[3], t[4])
            var n = t[1] ?? ""
            if n.hasSuffix("：") || n.hasSuffix(":") { n.removeLast() }
            out.append(Stamped(ms: ms, two: two, name: trim(n), text: ""))
        } else if !out.isEmpty {
            out[out.count - 1].text = join(out[out.count - 1].text, row)
        }
    }
    return out.filter { !$0.text.isEmpty }
}

func parseTranscript(_ raw: String) -> ParsedTranscript {
    var s = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    if s.unicodeScalars.first == "\u{FEFF}" { s.unicodeScalars.removeFirst() }
    let rows = s.components(separatedBy: "\n")
    var lines = cues(rows)
    var timed = !lines.isEmpty
    var clockStart: Int?
    if !timed {
        let st = stamped(rows)
        // 本文にたまたま時刻が 1 つあるだけのものは、時刻つきとみなさない
        if st.count >= 2 || (st.count == 1 && rows.filter { !trim($0).isEmpty }.count <= 2) {
            timed = true
            let allTwo = st.allSatisfy(\.two)
            // 「14:02」だけの形：5 分より後から始まる文字起こしはまずないので、時:分とみなす
            let hourMin = allTwo && st[0].ms >= 5 * 60_000 && st.allSatisfy { $0.ms < 24 * 60_000 }
            let ms = st.map { hourMin ? $0.ms * 60 : $0.ms }
            let clock = hourMin || (!allTwo && ms[0] >= 3_600_000 && ms[0] < day)
            let base = clock ? ms[0] - ms[0] % 60_000 : 0
            if clock { clockStart = base }
            var shift = 0
            var prev = ms[0]
            for (i, x) in st.enumerated() {
                if clock, ms[i] + shift < prev - day / 2 { shift += day } // 日付をまたいだ
                prev = ms[i] + shift
                lines.append(ImportLine(startMs: prev - base, endMs: 0, text: x.text, speaker: x.name))
            }
            // 同じ「14:02」が続くときは、重ならないようにずらす
            if hourMin { for i in lines.indices.dropFirst() where lines[i].startMs <= lines[i - 1].startMs { lines[i].startMs = lines[i - 1].startMs + 1000 } }
            lines = lines.enumerated().sorted { ($0.element.startMs, $0.offset) < ($1.element.startMs, $1.offset) }.map(\.element)
        } else {
            var t = 0
            for r in rows.map(trim) where !r.isEmpty && !notSpeech.has(r) {
                lines.append(ImportLine(startMs: t, endMs: t + guess(r), text: r, speaker: nil))
                t += guess(r)
            }
        }
    }
    // 「名前：本文」。時刻つきでほとんどの行にあれば名前。そうでなければ、1 度しか出ない「結論：…」のような文は名前とみなさない
    let split = lines.map { $0.speaker == nil ? splitName($0.text) : nil }
    var count: [String: Int] = [:]
    for x in split { if let n = x?.0 { count[n, default: 0] += 1 } }
    let named = split.filter { $0 != nil }.count
    let known = Set(lines.compactMap(\.speaker))
    let all = timed ? Double(named) >= Double(lines.count) * 0.8 : count.count == lines.count
    for i in lines.indices {
        guard let (n, body) = split[i], (count[n] ?? 0) >= 2 || all || known.contains(n) else { continue }
        lines[i].speaker = n
        lines[i].text = body
    }
    // 終わりが書いていないものは、長さの見当から（次の発言には重ねない）
    for i in lines.indices where lines[i].endMs == 0 {
        let gap = i + 1 < lines.count ? lines[i + 1].startMs - lines[i].startMs : 0
        lines[i].endMs = lines[i].startMs + (gap > 0 ? min(guess(lines[i].text), gap) : guess(lines[i].text))
    }
    var speakers: [String] = []
    for l in lines { if let n = l.speaker, !speakers.contains(n) { speakers.append(n) } }
    return ParsedTranscript(lines: lines, timed: timed, clockStartMs: clockStart, speakers: speakers)
}
