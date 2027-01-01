import Foundation
import Observation

// 対面の同時翻訳（17.104）。順番・遅れ・つなぎ・上限は TalkBoard（画面と通信を知らない）、送る・閉じるは TalkSession。
// 決まりは Mac の字幕（app/src-tauri/src/captions.rs）に合わせる。訳文は保存・同期・ログしない。

enum TalkLang: String, CaseIterable {
    case ja, en
    var locale: String { self == .ja ? "ja-JP" : "en-US" }
    var other: TalkLang { self == .ja ? .en : .ja }
}

struct TalkRow: Identifiable, Equatable {
    enum State { case hearing, pending, sending, waiting, ok, failed }
    let id: String
    let lang: TalkLang
    let startMs: Int
    var endMs: Int
    var text = ""
    var translated = ""
    var state = State.hearing
    /// 続きの区間と一度つないだか
    var joined = false
    /// 利用の上限（429）で訳せなかった。待てば使える
    var busy = false
    /// 文字になった時刻（待ちすぎを見る）
    var at: Date

    /// その言語の側に出す文。訳がまだ・失敗なら nil
    func text(on side: TalkLang) -> String? {
        let t = side == lang ? text : translated
        return t.isEmpty ? nil : t
    }
}

struct TalkRequest: Equatable {
    struct Context: Equatable { let lang: TalkLang; let text: String }
    let requestId: String
    let from: TalkLang
    let text: String
    let continuing: Bool
    let context: [Context]

    var json: JSON {
        .obj([
            "requestId": .str(requestId), "from": .str(from.rawValue), "to": .str(from.other.rawValue), "text": .str(text), "continuing": .bool(continuing),
            "context": .arr(context.map { .obj(["lang": .str($0.lang.rawValue), "text": .str($0.text)]) }),
        ])
    }
}

enum TalkReply: Equatable {
    case ok(String)
    case needMore
    case failed(status: Int, retryAfter: Int)
}

struct TalkBoard: Equatable {
    static let maxRows = 9
    private(set) var rows: [TalkRow] = []
    /// 言語ごとに同時 1 件（合わせて 2 件。サーバーの上限と同じ）
    private var sending: [TalkLang: String] = [:]
    /// 429・503 などのあと、ここまでは送らない
    private(set) var blockedUntil: Date?
    private var limited = false

    /// 区間ができた。文字になる前に、録音の順で場所を取る
    mutating func begin(id: String, lang: TalkLang, startMs: Int, endMs: Int, now: Date) {
        guard !rows.contains(where: { $0.id == id }) else { return }
        let i = rows.firstIndex { $0.startMs > startMs } ?? rows.count
        if i == 0, rows.count >= Self.maxRows { return }
        rows.insert(TalkRow(id: id, lang: lang, startMs: startMs, endMs: endMs, at: now), at: i)
        if rows.count > Self.maxRows { rows.removeFirst() }
    }

    /// 文字になった（空なら、声ではなかった）
    mutating func heard(id: String, text raw: String, now: Date) {
        guard let i = rows.firstIndex(where: { $0.id == id && $0.state == .hearing }) else { return }
        let text = Self.clean(raw)
        guard !text.isEmpty else {
            rows.remove(at: i)
            return
        }
        rows[i].text = text
        rows[i].at = now
        rows[i].state = Self.count(text) > 500 ? .failed : .pending
    }

    /// 文字にできなかった
    mutating func unheard(id: String) {
        guard let i = rows.firstIndex(where: { $0.id == id && $0.state == .hearing }) else { return }
        rows[i].state = .failed
    }

    /// アプリが裏に回った：まだ送っていない文は、あとからも送らない
    mutating func suspend() {
        rows.removeAll { $0.state == .hearing }
        for i in rows.indices where [.pending, .waiting].contains(rows[i].state) { rows[i].state = .failed }
    }

    /// 次に送る文。なければ nil（時間が経つだけでも変わるので、ときどき呼ぶ）
    mutating func next(now: Date) -> (id: String, request: TalkRequest)? {
        for lang in TalkLang.allCases {
            settleWaiting(lang, now)
            let blocked = blockedUntil.map { now < $0 } ?? false
            var n = 0
            for i in rows.indices.reversed() where rows[i].lang == lang && rows[i].state == .pending {
                n += 1
                if blocked || n > 3 || now.timeIntervalSince(rows[i].at) > 8 {
                    rows[i].state = .failed
                    rows[i].busy = blocked && limited
                }
            }
            // 続きを待っている文があるうちは、同じ言語の後の文を先に送らない
            guard sending[lang] == nil, !rows.contains(where: { $0.lang == lang && $0.state == .waiting }),
                  let i = rows.firstIndex(where: { $0.lang == lang && $0.state == .pending }) else { continue }
            // 前の区間がまだ文字になっていなければ、少しだけ待つ（OpenAI は後の区間が先に返ることがある）
            if rows[..<i].contains(where: { $0.lang == lang && $0.state == .hearing }), now.timeIntervalSince(rows[i].at) < 2 { continue }
            let r = rows[i]
            let context = rows[..<i].filter { !$0.text.isEmpty }.suffix(2).filter { Self.count($0.text) <= 150 }
                .map { TalkRequest.Context(lang: $0.lang, text: $0.text) }
            rows[i].state = .sending
            sending[lang] = r.id
            return (r.id, TalkRequest(requestId: ulid(now: now), from: lang, text: r.text, continuing: !"。！？?!.".contains(r.text.last!), context: context))
        }
        return nil
    }

    /// 返事は、頼んだ文にだけ入れる（遅れて届いても、新しい文には触らない）
    mutating func finish(id: String, reply: TalkReply, now: Date) {
        guard let lang = sending.first(where: { $0.value == id })?.key else { return }
        sending[lang] = nil
        if case .failed(let status, let retry) = reply {
            if [401, 403, 429, 503].contains(status) { limited = status == 429 }
            switch status {
            case 401, 403: blockedUntil = .distantFuture
            case 429: blockedUntil = now.addingTimeInterval(Double(min(max(retry, 1), 86_400)))
            case 503: blockedUntil = now.addingTimeInterval(Double(min(max(retry, 5), 86_400)))
            default: break
            }
        }
        guard let i = rows.firstIndex(where: { $0.id == id && $0.state == .sending }) else { return }
        switch reply {
        case .ok(let t):
            let text = Self.clean(t)
            rows[i].translated = text
            rows[i].state = text.isEmpty ? .failed : .ok
        case .needMore: rows[i].state = rows[i].joined ? .failed : .waiting
        case .failed(let status, _):
            rows[i].state = .failed
            rows[i].busy = status == 429
        }
    }

    /// 意味が決まらなかった文は、すぐ後の同じ言語の区間と一度だけつなぐ。来なければ終わらせる
    private mutating func settleWaiting(_ lang: TalkLang, _ now: Date) {
        guard let i = rows.firstIndex(where: { $0.lang == lang && $0.state == .waiting }) else { return }
        let r = rows[i], age = now.timeIntervalSince(r.at)
        guard i + 1 < rows.count else {
            if age > 7 { rows[i].state = .failed }
            return
        }
        let n = rows[i + 1]
        guard n.lang == lang, n.startMs - r.endMs <= 2000, age <= 12, [.hearing, .pending].contains(n.state) else {
            rows[i].state = .failed
            return
        }
        if n.state == .hearing { return }
        let text = r.text + (lang == .en ? " " : "") + n.text
        guard Self.count(text) <= 500 else {
            rows[i].state = .failed
            return
        }
        rows[i].text = text
        rows[i].endMs = n.endMs
        rows[i].at = n.at
        rows[i].joined = true
        rows[i].state = .pending
        rows.remove(at: i + 1)
    }

    /// 画面に出す、直前の文と今の文
    var shown: (previous: TalkRow?, current: TalkRow?) {
        let v = rows.filter { !$0.text.isEmpty || $0.state == .failed }
        return (v.dropLast().last, v.last)
    }

    /// サーバーの数え方（文字コードの数）と、断られる制御文字に合わせる
    private static func count(_ s: String) -> Int { s.unicodeScalars.count }
    private static func clean(_ s: String) -> String {
        let bad: (UInt32) -> Bool = { ($0 < 0x20 && ![0x09, 0x0A, 0x0D].contains($0)) || (0x7F...0x9F).contains($0) || (0x202A...0x202E).contains($0) || (0x2066...0x2069).contains($0) }
        var u = String.UnicodeScalarView()
        u.append(contentsOf: s.unicodeScalars.filter { !bad($0.value) })
        return String(u).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// 翻訳の画面を出している間だけある。閉じたら、待っている訳も捨てる
@MainActor
@Observable
final class TalkSession {
    typealias Send = @Sendable (TalkRequest) async -> TalkReply

    private(set) var board = TalkBoard()
    private(set) var lang = TalkLang.ja
    /// アプリが裏にいる
    private(set) var paused = false
    @ObservationIgnored private(set) var closed = false
    /// 裏から戻るたびに変える。前の番号の区間（戻る前に始まった発言）は訳さない
    @ObservationIgnored private var epoch = TalkSession.newEpoch()
    @ObservationIgnored private let send: Send
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var tasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var clockTask: Task<Void, Never>?
    private static var lastEpoch = 0
    private static func newEpoch() -> Int {
        lastEpoch += 1
        return lastEpoch
    }

    init(now: @escaping () -> Date = { Date() }, send: @escaping Send) {
        self.now = now
        self.send = send
        clockTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard let self, !self.closed else { return }
                self.drive()
            }
        }
    }

    /// 録音の区間に付ける印
    var tag: TalkTag { TalkTag(language: lang.locale, epoch: paused ? nil : epoch) }
    func accepts(_ e: Int?) -> Bool { !closed && !paused && e == epoch }

    func choose(_ l: TalkLang) { lang = l }

    func begin(id: String, lang: TalkLang, startMs: Int, endMs: Int) {
        guard !closed else { return }
        board.begin(id: id, lang: lang, startMs: startMs, endMs: endMs, now: now())
    }
    func heard(id: String, text: String) {
        guard !closed else { return }
        board.heard(id: id, text: text, now: now())
        drive()
    }
    func unheard(id: String) {
        guard !closed else { return }
        board.unheard(id: id)
        drive()
    }

    func pause() {
        guard !closed, !paused else { return }
        paused = true
        board.suspend()
    }
    func resume() {
        guard !closed, paused else { return }
        paused = false
        epoch = Self.newEpoch()
    }

    func close() {
        closed = true
        clockTask?.cancel()
        tasks.values.forEach { $0.cancel() }
        tasks = [:]
        board = TalkBoard()
    }

    /// 送れる文を送る（同時 2 件まで。失敗しても送り直さない）
    func drive() {
        guard !closed, !paused else { return }
        var b = board
        while let job = b.next(now: now()) {
            tasks[job.id] = Task { [weak self, send] in
                let reply = await send(job.request)
                guard let self, !self.closed else { return }
                self.tasks[job.id] = nil
                self.board.finish(id: job.id, reply: reply, now: self.now())
                self.drive()
            }
        }
        if b != board { board = b }
    }
}

// ---------------------------------------------------------------- サーバー

enum TalkServer {
    /// 使えるなら nil、使えないなら理由
    static func problem(_ api: API) async -> String? {
        do { return problem(try await api.send("GET", "/v1/translate/status", timeout: 5)) }
        catch { return problem(error as? APIError ?? .offline) }
    }
    static func problem(_ status: JSON) -> String? {
        if status["available"].bool == true { return nil }
        switch status["reason"].string {
        case "anthropic_not_configured":
            return status["detail"].string == nil
                ? "サーバーに Claude の API キーが設定されていません。ブラウザ版の設定で登録してください。"
                : "Claude の API キーが使えません。ブラウザ版の設定で確かめてください。"
        case "disabled": return "サーバーで同時翻訳を停止しています。"
        case "rate_limited": return "翻訳が混み合っています。しばらく待ってから、もう一度押してください。"
        case "model_unavailable": return "翻訳のモデルを使えません。Claude の設定を確かめてください。"
        default: return "翻訳サービスにつながりません。少し待ってから、もう一度押してください。"
        }
    }
    static func problem(_ e: APIError) -> String {
        switch e.status {
        case 0: return "サーバーにつながりません。通信を確かめてください。"
        case 401: return "ログインの期限が切れています。録音を終えてから、ログインし直してください。"
        case 403, 404: return "サーバーを更新してください。今のサーバーは、iPhone の同時翻訳に対応していません。"
        case 429: return "翻訳が混み合っています。しばらく待ってから、もう一度押してください。"
        default: return "翻訳サービスの状態を確かめられません。少し待ってから、もう一度押してください。"
        }
    }

    static func send(_ api: API) -> TalkSession.Send {
        { q in
            do {
                let r = try await api.send("POST", "/v1/translate", json: q.json, timeout: 4)
                guard r["requestId"].string == q.requestId else { return .failed(status: 502, retryAfter: 0) }
                return r["status"].string == "need_more" ? .needMore : .ok(r["translation"].string ?? "")
            } catch {
                let e = error as? APIError ?? .offline
                return .failed(status: e.status, retryAfter: e.retryAfter)
            }
        }
    }
}

#if DEBUG
/// 自動試験・画面の確認用（MYREC_DEMO_TRANSLATE=1・long・fail・busy）。マイクもサーバーの翻訳も使わず、決まった発言と訳を出す
enum TalkDemo {
    static var mode: String? { ProcessInfo.processInfo.environment["MYREC_DEMO_TRANSLATE"] }

    static func line(_ l: TalkLang) -> (text: String, translated: String) {
        if mode == "long" {
            let ja = "来月の導入について確認させてください。最初の二週間は今の仕組みと並べて動かし、問題がなければ月末に切り替えます。その間の問い合わせは私たちの窓口でまとめて受け、毎週金曜日に状況をお知らせします。費用は見積もりのとおりで、追加はありません。"
            let en = "Let me confirm the rollout next month. For the first two weeks we will run it alongside the current system, and if there are no problems we will switch over at the end of the month. We will handle all questions through our support desk during that time and send you an update every Friday. The cost is as quoted, with nothing extra."
            return l == .ja ? (ja, en) : (en, ja)
        }
        return l == .ja ? ("来月から始められますか。", "Can we start next month?") : ("Yes, the first Monday works for us.", "はい、最初の月曜日で大丈夫です。")
    }

    static let send: TalkSession.Send = { q in
        try? await Task.sleep(nanoseconds: 700_000_000)
        if mode == "busy" { return .failed(status: 429, retryAfter: 30) }
        return mode == "fail" ? .failed(status: 502, retryAfter: 0) : .ok(line(q.from).translated)
    }
}
#endif
