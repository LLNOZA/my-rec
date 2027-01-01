import Foundation
import Observation
import UIKit

struct Cached: Codable {
    var id: String
    var seq: Int
    var doc: JSON
    var dirty: Bool
    var deleted: Bool
}

struct PendingUpload: Codable, Equatable {
    var meetingId: String
    var file: String
}

struct Meta: Codable {
    var lastSeq = 0
    var uploads: [PendingUpload] = []
    /// この iPhone で録音中だった会議（途中でアプリが終わったときに、次の起動で閉じる）
    var liveMeetingId: String?
    var liveRunId: String?
}

/// 録音中の状態
@Observable
final class LiveState {
    let meetingId: String
    let runId: String
    let startedAt: Date
    var engine: EngineKind
    var level: Float = 0
    var speaking = false
    var pending = 0
    var interrupted = false
    var stopping = false
    var error: String?
    @ObservationIgnored var failed: [Recorder.Segment] = []
    var failedCount = 0

    init(meetingId: String, runId: String, startedAt: Date, engine: EngineKind) {
        self.meetingId = meetingId
        self.runId = runId
        self.startedAt = startedAt
        self.engine = engine
    }
}

struct AppError: LocalizedError {
    var message: String
    var errorDescription: String? { message }
}

@MainActor
@Observable
final class AppModel {
    /// 既定のサーバー。ビルド時にリポジトリ直下の .env.local の MYREC_SERVER_URL から Info.plist の MyrecServer に入る（project.yml）。空もありうる
    static let defaultServer = ((Bundle.main.object(forInfoDictionaryKey: "MyrecServer") as? String) ?? "").trimmingCharacters(in: .whitespaces)

    var serverURL: String
    var token: String?
    var userName: String
    var userEmail: String
    var userId: String

    /// 会議の文書（画面が見る元）。書くときは put / replaceAll を通す（覚え直しをその会議の分だけ直すため）
    private var docStore: [String: Cached] = [:]
    var docs: [String: Cached] { docStore }
    /// 1 件を書き換える（nil で消す）。字幕の覚え直しはその会議の分だけ捨て、一覧はその行だけ入れ替える。
    /// 以前はどの会議が変わっても全部を作り直していた（録音中は字幕が 1 つ入るたびに、全会議を読み直して並べ直していた）
    func put(_ id: String, _ c: Cached?) {
        docStore[id] = c
        uttCache[id] = nil
        linkCache = nil
        guard var l = listCache else { return }
        if let i = l.meetings.firstIndex(where: { $0.id == id }) {
            l.meetings.remove(at: i)
            l.rows.remove(at: i)
        }
        if let c, !c.deleted {
            let m = MeetingDoc(json: c.doc)
            let at = m.startedAt
            let i = l.meetings.firstIndex(where: { $0.startedAt < at }) ?? l.meetings.count
            l.meetings.insert(m, at: i)
            l.rows.insert(MeetingRowInfo(m), at: i)
        }
        listCache = l
    }
    private func replaceAll(_ d: [String: Cached]) {
        docStore = d
        listCache = nil
        linkCache = nil
        uttCache = [:]
    }
    /// 一覧（新しい順）と、一覧の行に出す中身。会議が変わるまで作り直さない（毎回すべての会議を並べ直すと重い）
    /// 会議ごとの、並べた字幕（隠したものを除く）。会議が変わるまで作り直さない
    @ObservationIgnored private var uttCache: [String: [Utterance]] = [:]
    @ObservationIgnored private var listCache: (meetings: [MeetingDoc], rows: [MeetingRowInfo])?
    /// 予定と記録の結び付きを引く表（カレンダーが予定ごとに引く。会議が変わるまで作り直さない）
    @ObservationIgnored private var linkCache: CalendarLinks?
    /// ファイルの書き込みは裏で（画面を止めない）。消す・書くの順を守るため 1 本に並べる
    @ObservationIgnored private lazy var writer = DocWriter(dir: docsDir)
    var syncing = false
    /// 手元の会議を読み終えたか（17.45）
    @ObservationIgnored private(set) var ready = false
    var syncError: String?
    /// ログイン画面に出す知らせ（期限切れなど）
    var loginNote: String?
    var uploadNote: String?
    var lastSyncedAt: Date?
    var live: LiveState?
    /// 対面の同時翻訳（17.104）。画面を出している間だけあり、その間だけ画面を消さない
    private(set) var talk: TalkSession? {
        didSet { UIApplication.shared.isIdleTimerDisabled = talk != nil }
    }
    var toast: String?

    var engine: EngineKind
    var language: String
    var botName: String
    @ObservationIgnored private var botNamePush: Task<Void, Never>?
    @ObservationIgnored private var applyingRemotePrefs = false
    /// 単語登録（サーバーに置く。Mac アプリ・ブラウザ版と同じ一覧）
    var vocabulary: [String]
    /// 要約を作っている会議
    var summarizing: Set<String> = []

    @ObservationIgnored private var meta = Meta()
    @ObservationIgnored private var revs: [String: Int] = [:]
    @ObservationIgnored private var recorder: Recorder?
    @ObservationIgnored private var deviceChain: Task<Void, Never>?
    @ObservationIgnored private var debounce: Task<Void, Never>?
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var syncAgain = false
    @ObservationIgnored private var checkingBots = false
    @ObservationIgnored private let dir: URL

    private var docsDir: URL { dir.appendingPathComponent("docs") }
    private var recDir: URL { dir.appendingPathComponent("recordings") }
    private let ud = UserDefaults.standard

    init() {
        dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("myrec")
        serverURL = ud.string(forKey: "serverURL") ?? AppModel.defaultServer
        userName = ud.string(forKey: "userName") ?? ""
        userEmail = ud.string(forKey: "userEmail") ?? ""
        userId = ud.string(forKey: "userId") ?? ""
        engine = EngineKind(rawValue: ud.string(forKey: "engine") ?? "") ?? .device
        language = ud.string(forKey: "language") ?? "ja-JP"
        botName = ud.string(forKey: "botName") ?? "myrec 録音"
        vocabulary = ud.stringArray(forKey: "vocabulary") ?? []
        token = Keychain.get("token")
        try? FileManager.default.createDirectory(at: docsDir, withIntermediateDirectories: true)
        try? FileManager.default.createDirectory(at: recDir, withIntermediateDirectories: true)
        load()
    }

    var loggedIn: Bool { token != nil }
    var api: API? {
        guard let token, let u = URL(string: serverURL) else { return nil }
        return API(base: u, token: token)
    }

    var meetings: [MeetingDoc] { list.meetings }
    /// 一覧の行（軽い形。SwiftUI が会議の文書まるごとを比べずに済む）
    var meetingRows: [MeetingRowInfo] { list.rows }
    private var list: (meetings: [MeetingDoc], rows: [MeetingRowInfo]) {
        let d = docs // 変わったら画面を描き直すため、ここで docs を読む
        if let c = listCache { return c }
        let ms = d.values.filter { !$0.deleted }.map { MeetingDoc(json: $0.doc) }.map { ($0, $0.startedAt) }.sorted { $0.1 > $1.1 }.map(\.0)
        let c = (ms, ms.map(MeetingRowInfo.init))
        listCache = c
        return c
    }
    /// 予定と記録の結び付きの表。以前は予定を 1 つ描くたびに全部の会議を見て、始めた時刻を読み直していた（カレンダーが重かった）
    var calendarLinks: CalendarLinks {
        let l = list // docs を読む（会議が変われば描き直す）
        if let c = linkCache { return c }
        let c = CalendarLinks(l.meetings, starts: l.rows.map(\.startedAt))
        linkCache = c
        return c
    }
    /// 並べた字幕（隠したものを除く）。画面を描くたびに全部を並べ直さない
    func visibleUtterances(_ id: String) -> [Utterance] {
        guard let m = doc(id) else { return [] }
        if let u = uttCache[id] { return u }
        let u = m.visibleUtterances
        uttCache[id] = u
        return u
    }
    func doc(_ id: String) -> MeetingDoc? {
        guard let c = docs[id], !c.deleted else { return nil }
        return MeetingDoc(json: c.doc)
    }
    var pendingCount: Int { docs.values.filter(\.dirty).count + meta.uploads.count }

    func savePrefs() {
        ud.set(engine.rawValue, forKey: "engine")
        ud.set(language, forKey: "language")
        ud.set(botName, forKey: "botName")
    }

    // ---------------------------------------------------------------- 保存

    /// 17.45 会議の文書は裏で読む（数百件の長い会議を読むあいだ、起動の画面を止めない）。
    /// 読み終えるまでは同期しない（手元の文書を知らないまま取り込むと、古い版で上書きしてしまう）
    private func load() {
        if let d = try? Data(contentsOf: dir.appendingPathComponent("meta.json")), let m = try? JSONDecoder().decode(Meta.self, from: d) { meta = m }
        let docsDir = docsDir
        Task.detached(priority: .userInitiated) { [weak self] in
            let loaded = AppModel.readDocs(docsDir)
            await MainActor.run {
                guard let self else { return }
                // 読んでいるあいだに作った・変えた会議は、そちらを残す
                var merged = loaded
                for (k, v) in self.docs { merged[k] = v }
                self.replaceAll(merged)
                self.ready = true
                self.recoverInterrupted()
                if self.loggedIn { Task { await self.sync() } }
            }
        }
    }
    nonisolated private static func readDocs(_ docsDir: URL) -> [String: Cached] {
        let files = (try? FileManager.default.contentsOfDirectory(at: docsDir, includingPropertiesForKeys: nil)) ?? []
        var loaded: [String: Cached] = [:]
        for f in files where f.pathExtension == "json" {
            // JSONDecoder で JSON（値ごとに型を試す）を読むと遅いので、速い読み方で読んでから組み立てる
            if let d = try? Data(contentsOf: f), let j = try? JSON.parse(d), let id = j["id"].string {
                loaded[id] = Cached(id: id, seq: j["seq"].int ?? 0, doc: j["doc"], dirty: j["dirty"].bool ?? false, deleted: j["deleted"].bool ?? false)
            }
        }
        return loaded
    }
    /// どこまで同期したか（lastSeq）も入っている。会議の文書より先に書くと、その間にアプリが落ちたとき、
    /// 「受け取った」ことだけが残って、その会議が二度と一覧に出ない。だから文書を書き終えてから書く
    private func saveMeta() {
        if let d = try? JSONEncoder().encode(meta) { writer.writeAfterDocs(d, to: dir.appendingPathComponent("meta.json")) }
    }
    private func saveDoc(_ c: Cached) { writer.save(c) }
    private func removeDoc(_ id: String) {
        put(id, nil)
        revs[id] = nil
        let files = [docsDir.appendingPathComponent("\(id).json"), recDir.appendingPathComponent(id)]
        writer.remove(id, files)
        if meta.uploads.contains(where: { $0.meetingId == id }) {
            meta.uploads.removeAll { $0.meetingId == id }
            saveMeta()
        }
    }
    private func wipeLocal() {
        for id in Array(docs.keys) { removeDoc(id) }
        meta = Meta()
        saveMeta()
    }

    // ---------------------------------------------------------------- 変更

    func mutate(_ id: String, pushAfter: Double = 0.8, _ f: (inout MeetingDoc) -> Void) {
        guard var c = docs[id], !c.deleted else { return }
        var d = MeetingDoc(json: c.doc)
        f(&d)
        guard d.json != c.doc else { return }
        c.doc = d.json
        c.dirty = true
        put(id, c)
        revs[id, default: 0] += 1
        saveDoc(c)
        scheduleSync(after: pushAfter)
    }

    func create(_ d: MeetingDoc) {
        let c = Cached(id: d.id, seq: 0, doc: d.json, dirty: true, deleted: false)
        put(d.id, c)
        revs[d.id, default: 0] += 1
        saveDoc(c)
        scheduleSync(after: 0.8)
    }

    func deleteMeeting(_ id: String) {
        guard var c = docs[id] else { return }
        if c.seq == 0 {
            removeDoc(id)
            return
        }
        c.deleted = true
        c.dirty = true
        put(id, c)
        revs[id, default: 0] += 1
        saveDoc(c)
        scheduleSync(after: 0.3)
    }

    // ---------------------------------------------------------------- ログイン

    func login(server: String, email: String, password: String) async throws {
        var s = server.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("/") { s.removeLast() }
        guard let u = URL(string: s), let scheme = u.scheme, ["http", "https"].contains(scheme), u.host != nil else {
            throw AppError(message: "サーバーの URL が正しくありません")
        }
        var body: JSON = .obj(["password": .str(password), "client": .str("web"), "name": .str("iPhone")])
        let mail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        if !mail.isEmpty { body["email"] = .str(mail) }
        let r = try await API(base: u, token: nil).send("POST", "/v1/login", json: body)
        guard let t = r["token"].string else { throw AppError(message: "サーバーの応答が正しくありません") }
        let newId = r["user"]["id"].string ?? ""
        // 別のユーザーで入り直したら、前のユーザーの会議を手元から消す
        if newId != userId || s != serverURL { wipeLocal() }
        serverURL = s
        userId = newId
        userName = r["user"]["name"].string ?? ""
        userEmail = r["user"]["email"].string ?? mail
        ud.set(s, forKey: "serverURL")
        ud.set(userId, forKey: "userId")
        ud.set(userName, forKey: "userName")
        ud.set(userEmail, forKey: "userEmail")
        Keychain.set("token", t)
        token = t
        loginNote = nil
        startLoop()
        await sync()
    }

    func logout() async {
        if live != nil { await stopRecording() }
        if let api { _ = try? await api.send("POST", "/v1/logout") }
        loggedOut()
    }

    /// ログアウト：手元の会議・録音は消さない（まだ送っていない録音を失わないため）。
    /// 別のユーザーでログインしたときに、前のユーザーの分を消す（login の wipeLocal）。ログインしていない間は画面に出ない
    private func loggedOut() {
        loop?.cancel()
        loop = nil
        Keychain.set("token", nil)
        token = nil
        syncError = nil
        uploadNote = nil
        lastSyncedAt = nil
    }

    /// サーバーが 401（ログインの期限切れ・トークンの取り消し）：手元のデータは消さずに、ログインし直してもらう。
    /// 録音中はログイン画面に切り替えず、録音を続ける（終えたあとの同期で 401 ならログイン画面へ）
    private func sessionExpired() {
        if live != nil {
            syncError = "ログインの期限が切れました。録音はこのまま続きます。終えたあと、ログインし直すと送ります。"
            return
        }
        loggedOut()
        loginNote = "ログインの期限が切れました。もう一度ログインしてください。この iPhone の会議と録音はそのまま残っていて、ログインし直すと送ります。"
    }

    // ---------------------------------------------------------------- 同期

    /// 画面が前にある間、15 秒ごとに同期し、5 秒ごとに録音ボットを確かめる
    func startLoop() {
        guard loop == nil, loggedIn else { return }
        loop = Task { [weak self] in
            var n = 0
            while !Task.isCancelled {
                guard let self else { return }
                // 裏に回っている間（録音中だけ動く）は、同期を 1 分ごとにし、ボットの確かめはしない（電池のため）
                let front = UIApplication.shared.applicationState == .active
                if n % (front ? 3 : 12) == 0 { await self.sync() }
                if n % 60 == 0 { await self.loadVocabulary(); await self.loadPrefs() }
                if front { await self.checkBots() }
                n += 1
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
    }
    /// 裏で書いているファイルを書き終える（アプリが裏に回るとき。止められる前に残す）
    func flushWrites() { writer.flush() }

    func stopLoop() {
        loop?.cancel()
        loop = nil
    }

    func scheduleSync(after: Double) {
        debounce?.cancel()
        debounce = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(after * 1_000_000_000))
            if Task.isCancelled { return }
            await self?.sync()
        }
    }

    func sync() async {
        guard let api, ready else { return }
        if syncing {
            syncAgain = true
            return
        }
        syncing = true
        do {
            for _ in 0..<3 {
                try await pull(api)
                // 会議を先に、録音をあとに送る。録音だけ届いている間は、サーバーがだれの録音か分からず再生できない
                let more = (try? await pushDirty(api)) ?? true
                await uploadRecordings(api)
                if try await pushDirty(api) == false, !more { break }
            }
            syncError = nil
            lastSyncedAt = Date()
        } catch let e as APIError {
            if e.status == 401 { sessionExpired() } else { syncError = e.message }
        } catch {
            syncError = error.localizedDescription
        }
        syncing = false
        if syncAgain {
            syncAgain = false
            scheduleSync(after: 0.3)
        }
    }

    private func pull(_ api: API) async throws {
        var more = true
        while more {
            let since = meta.lastSeq
            let r = try await api.send("GET", "/v1/sync/pull?since=\(since)&limit=200")
            for d in r["docs"].array { applyRemote(d) }
            more = r["more"].bool ?? false
            let last = r["last"].int ?? since
            if last <= since { more = false }
            meta.lastSeq = max(since, last)
        }
        saveMeta()
    }

    private func applyRemote(_ d: JSON) {
        guard let id = d["id"].string, let seq = d["seq"].int else { return }
        let deleted = d["deleted"].bool ?? false
        guard var local = docs[id] else {
            if !deleted {
                let c = Cached(id: id, seq: seq, doc: d["data"], dirty: false, deleted: false)
                put(id, c)
                saveDoc(c)
            }
            return
        }
        if seq <= local.seq { return }
        if deleted {
            // 録音中の会議は、ほかの端末から消されても消さずに送り直す
            if live?.meetingId == id {
                local.seq = seq
                local.dirty = true
                put(id, local)
                saveDoc(local)
            } else {
                removeDoc(id)
            }
            return
        }
        local.seq = seq
        let endedElsewhere = live?.meetingId == id && d["data"]["meeting"]["status"].string != "active"
        if local.deleted {
            // 手元で消した会議：消す方を送り直す
        } else if local.dirty || endedElsewhere {
            // 録音中の会議は、ほかの端末で終わりにされても記録中のまま。手元の内容を送り直す
            if endedElsewhere { local.dirty = true }
            local.doc = MeetingDoc.merge(local: MeetingDoc(json: local.doc), remote: MeetingDoc(json: d["data"])).json
        } else {
            local.doc = d["data"]
        }
        put(id, local)
        saveDoc(local)
    }

    /// 手元で変えた会議を送る。衝突があれば true（取り込みからやり直す）
    private func pushDirty(_ api: API) async throws -> Bool {
        let batch = Array(docs.values.filter(\.dirty).prefix(50))
        guard !batch.isEmpty else { return false }
        let sent = Dictionary(uniqueKeysWithValues: batch.map { ($0.id, revs[$0.id] ?? 0) })
        let body: JSON = .obj(["docs": .arr(batch.map { c in
            .obj(["id": .str(c.id), "baseSeq": .num(Double(c.seq)), "deleted": .bool(c.deleted), "data": c.deleted ? .null : c.doc])
        })])
        let r = try await api.send("POST", "/v1/sync/push", json: body, timeout: 60)
        var again = batch.count == 50
        for res in r["results"].array {
            guard let id = res["id"].string, var c = docs[id] else { continue }
            if res["ok"].bool == true {
                if c.deleted {
                    removeDoc(id)
                    continue
                }
                c.seq = res["seq"].int ?? c.seq
                // 送っている間に変わっていたら、次の回でもう一度送る
                if (revs[id] ?? 0) == sent[id] { c.dirty = false } else { again = true }
                put(id, c)
                saveDoc(c)
            } else if res["reason"].string == "conflict" {
                meta.lastSeq = min(meta.lastSeq, c.seq)
                again = true
            } else {
                // ほかのユーザーの会議と同じ ID など：送るのをやめる
                c.dirty = false
                put(id, c)
                saveDoc(c)
                syncError = "一部の会議を保存できませんでした"
            }
        }
        return again
    }

    // ---------------------------------------------------------------- 録音の保存（クラウド）

    private func recordingURL(_ u: PendingUpload) -> URL { recDir.appendingPathComponent(u.meetingId).appendingPathComponent(u.file) }

    private func uploadRecordings(_ api: API) async {
        for u in meta.uploads {
            if live?.meetingId == u.meetingId { continue }
            let url = recordingURL(u)
            guard FileManager.default.fileExists(atPath: url.path), let c = docs[u.meetingId], !c.deleted else {
                meta.uploads.removeAll { $0 == u }
                saveMeta()
                continue
            }
            // 会議がまだサーバーにない：録音は手元に残し、会議が届いてから送る
            if c.seq == 0, c.dirty { continue }
            do {
                // 種類はサーバーがファイル名から決める
                try await api.upload("/v1/files/meetings/\(u.meetingId)/\(u.file)", file: url, contentType: u.file.hasSuffix(".m4a") ? "audio/mp4" : "application/octet-stream")
                mutate(u.meetingId) { d in
                    if d.json["audio"].isNull && d.json["video"].isNull { d.json["audio"] = .obj(["file": .str(u.file), "status": .str("ready")]) }
                }
                try? FileManager.default.removeItem(at: url)
                meta.uploads.removeAll { $0 == u }
                saveMeta()
                uploadNote = nil
            } catch let e as APIError {
                if e.status == 413 || e.status == 404 || e.status == 400 {
                    meta.uploads.removeAll { $0 == u }
                    saveMeta()
                    uploadNote = "録音を保存できませんでした（\(e.message)）"
                } else {
                    uploadNote = e.status == 503 ? "サーバーに音声の保存先がないため、録音はこの iPhone にだけ残っています" : "録音をまだ送れていません（\(e.message)）"
                }
            } catch {}
        }
    }

    /// 再生する音声の場所。まだ送っていない録音は手元のファイル、送ったものは署名つき URL
    func playbackURL(_ id: String) async throws -> URL {
        if let u = meta.uploads.first(where: { $0.meetingId == id }) {
            let url = recordingURL(u)
            if FileManager.default.fileExists(atPath: url.path) { return url }
        }
        guard let api, let d = doc(id), let file = d.audioFile else { throw AppError(message: "この会議には録音がありません") }
        let r = try await api.send("POST", "/v1/files-sign", json: .obj(["key": .str("meetings/\(id)/\(file)")]))
        guard let p = r["url"].string else { throw AppError(message: "録音を取り出せませんでした") }
        return api.url(p)
    }
    func hasAudio(_ id: String) -> Bool {
        meta.uploads.contains { $0.meetingId == id } || doc(id)?.audioFile != nil
    }

    // ---------------------------------------------------------------- 録音と文字起こし

    func startRecording(title: String? = nil, extra: [String: JSON] = [:]) async throws {
        guard live == nil else { throw AppError(message: "すでに録音中です") }
        guard await Recorder.requestMicPermission() else {
            throw AppError(message: "マイクが許可されていません。「設定」アプリの myrec で、マイクをオンにしてください")
        }
        if engine == .device, await Transcriber.requestSpeechPermission() == false {
            throw AppError(message: "音声認識が許可されていません。「設定」アプリの myrec で音声認識をオンにするか、myrec の設定で OpenAI を選んでください")
        }
        guard live == nil else { throw AppError(message: "すでに録音中です") }
        let now = Date()
        let df = DateFormatter()
        df.dateFormat = "M/d HH:mm"
        let id = ulid(now: now)
        let runId = ulid(now: now)
        var d = MeetingDoc.new(id: id, title: title ?? "録音 \(df.string(from: now))", meetingUrl: nil, startedAt: now)
        for (k, v) in extra { d.json[k] = v }
        d.json["runs"] = .arr([.obj([
            "id": .str(runId), "engine": .str(engine.rawValue), "startedMs": .num(0), "stoppedMs": .null, "status": .str("running"),
            "tracks": .arr([.obj(["id": .str(ulid(now: now)), "kind": .str("mic"), "device": .str("iPhone"), "status": .str("running"), "file": .null])]),
        ])])
        let state = LiveState(meetingId: id, runId: runId, startedAt: now, engine: engine)
        let rec = Recorder()
        rec.onSegment = { [weak self] seg in Task { @MainActor in self?.onSegment(seg, state) } }
        // 画面が見えていない間は、音の大きさを画面に渡さない（電池のため）
        rec.onLevel = { lv in Task { @MainActor in if UIApplication.shared.applicationState == .active { state.level = lv } } }
        rec.onSpeaking = { on in Task { @MainActor in state.speaking = on } }
        rec.onInterrupted = { on in Task { @MainActor in state.interrupted = on } }
        rec.onGap = { [weak self] a, b in Task { @MainActor in
            self?.mutate(id, pushAfter: 4) { d in
                var g = d.json["gaps"].array
                g.append(.obj(["startMs": .num(Double(a)), "endMs": .num(Double(b))]))
                d.json["gaps"] = .arr(g)
            }
        } }
        do {
            try rec.start(fileURL: recDir.appendingPathComponent(id).appendingPathComponent("rec-\(runId).m4a"))
        } catch {
            throw AppError(message: "録音を始められませんでした（\(error.localizedDescription)）")
        }
        create(d)
        recorder = rec
        live = state
        meta.liveMeetingId = id
        meta.liveRunId = runId
        saveMeta()
    }

    private func onSegment(_ raw: Recorder.Segment, _ state: LiveState) {
        state.pending += 1
        let kind = state.engine
        let lang = raw.language ?? language
        let hints = vocabulary
        let api = self.api
        let id = ulid()
        // やり直しでも同じ言語で認識する。やり直した区間は訳さない
        var seg = raw
        seg.language = lang
        seg.talkEpoch = nil
        let talk = talk.flatMap { $0.accepts(raw.talkEpoch) ? $0 : nil }
        if let l = TalkLang.allCases.first(where: { $0.locale == lang }) { talk?.begin(id: id, lang: l, startMs: seg.startMs, endMs: seg.endMs) }
        let work: @MainActor () async -> Void = { [weak self, seg] in
            defer { state.pending -= 1 }
            do {
                let text = try await Transcriber.text(seg.samples, kind: kind, api: api, language: lang, hints: hints)
                let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                talk?.heard(id: id, text: t)
                guard !t.isEmpty else { return }
                self?.mutate(state.meetingId, pushAfter: 4) { d in
                    d.appendUtterance(id: id, startMs: seg.startMs, endMs: seg.endMs, text: t, engine: kind.rawValue)
                }
            } catch {
                talk?.unheard(id: id)
                state.failed.append(seg)
                state.failedCount = state.failed.count
                state.error = error.localizedDescription
            }
        }
        if kind == .device {
            // 端末内蔵は 1 つずつ
            let prev = deviceChain
            deviceChain = Task { @MainActor in
                await prev?.value
                await work()
            }
        } else {
            Task { @MainActor in await work() }
        }
    }

    /// 文字にできなかった区間を、今のエンジンでやり直す
    func retryFailed() {
        guard let state = live else { return }
        let segs = state.failed
        state.failed = []
        state.failedCount = 0
        state.error = nil
        state.engine = engine
        for s in segs { onSegment(s, state) }
    }

    /// 同時翻訳を始める。使えなければ理由を投げ、録音には触らない
    func startTalk() async throws {
        guard let state = live, !state.stopping, talk == nil else { return }
        var send: TalkSession.Send?
        #if DEBUG
        if TalkDemo.mode != nil { send = TalkDemo.send }
        #endif
        if send == nil {
            // 内蔵の認識が使えないとき、勝手に OpenAI へ切り替えて音声を外に送らない
            if state.engine == .device, !TalkLang.allCases.allSatisfy({ Transcriber.supportsOnDevice($0.locale) }) {
                throw AppError(message: "この iPhone の内蔵の音声認識は、日本語と英語の両方には対応していません。設定で OpenAI を選んでください。")
            }
            guard let api else { throw AppError(message: "ログインしてください") }
            if let problem = await TalkServer.problem(api) { throw AppError(message: problem) }
            send = TalkServer.send(api)
        }
        // 確かめている間に録音が終わった
        guard let send, live === state, !state.stopping, talk == nil else { return }
        talk = TalkSession(send: send)
        if UIApplication.shared.applicationState == .background { talk?.pause() }
        applyTalk()
    }

    /// 話す言語を変える（もう片方が押されるまで続く）
    func switchTalk(_ lang: TalkLang) {
        guard let talk, talk.lang != lang else { return }
        talk.choose(lang)
        applyTalk()
    }

    /// 翻訳だけ終える。録音と文字起こしは設定の言語で続く
    func endTalk() {
        guard let talk else { return }
        talk.close()
        self.talk = nil
        recorder?.setTalk(nil)
    }

    /// アプリが裏にいる間は訳さない。戻ったら、その後の発言から訳す
    func pauseTalk(_ on: Bool) {
        guard let talk, talk.paused != on else { return }
        if on { talk.pause() } else { talk.resume() }
        recorder?.setTalk(talk.tag)
    }

    private func applyTalk() {
        guard let talk else { return }
        var tag = talk.tag
        #if DEBUG
        if TalkDemo.mode != nil, let state = live {
            tag.epoch = nil // マイクの音は訳さない
            let lang = talk.lang, id = ulid(), ms = Int(Date().timeIntervalSince(state.startedAt) * 1000)
            Task {
                try? await Task.sleep(nanoseconds: 700_000_000)
                talk.begin(id: id, lang: lang, startMs: ms, endMs: ms + 500)
                talk.heard(id: id, text: TalkDemo.line(lang).text)
            }
        }
        #endif
        recorder?.setTalk(tag)
    }

    /// 録音中の「今」に印を付ける
    func addHighlight() {
        guard let state = live else { return }
        let ms = max(0, Int(Date().timeIntervalSince(state.startedAt) * 1000))
        mutate(state.meetingId, pushAfter: 2) { $0.addHighlight(ms: ms) }
    }

    func resumeIfInterrupted() {
        guard let state = live, state.interrupted else { return }
        if recorder?.resumeAfterInterruption() == true { state.interrupted = false }
    }

    func stopRecording() async {
        guard let state = live, !state.stopping else { return }
        state.stopping = true
        endTalk()
        let stoppedMs = Int(Date().timeIntervalSince(state.startedAt) * 1000)
        recorder?.stop()
        recorder = nil
        // 残りの区間が文字になるのを待つ（長くても 90 秒）
        try? await Task.sleep(nanoseconds: 300_000_000)
        let deadline = Date().addingTimeInterval(90)
        while state.pending > 0, Date() < deadline { try? await Task.sleep(nanoseconds: 200_000_000) }
        let id = state.meetingId
        mutate(id) { d in
            d.updateRun(id: state.runId) { r in
                r["status"] = .str("stopped")
                r["stoppedMs"] = .num(Double(stoppedMs))
                r["tracks"] = .arr(r["tracks"].array.map { t in
                    var t = t
                    t["status"] = .str("stopped")
                    return t
                })
            }
            d.end()
        }
        meta.uploads.append(PendingUpload(meetingId: id, file: "rec-\(state.runId).m4a"))
        meta.liveMeetingId = nil
        meta.liveRunId = nil
        saveMeta()
        if state.failedCount > 0 { toast = "文字にできなかった区間が \(state.failedCount) 件あります。録音は保存しています" }
        live = nil
        await sync()
    }

    /// 録音の途中でアプリが終わっていたら、その会議を「中断」として閉じる
    private func recoverInterrupted() {
        guard let id = meta.liveMeetingId, let runId = meta.liveRunId else { return }
        meta.liveMeetingId = nil
        meta.liveRunId = nil
        if docs[id] != nil {
            mutate(id) { d in
                let lastMs = d.utterances.last?.endMs ?? 0
                d.updateRun(id: runId) { r in
                    r["status"] = .str("stopped")
                    r["stoppedMs"] = .num(Double(lastMs))
                }
                d.json["meeting"]["status"] = .str("interrupted")
                d.json["meeting"]["endedAt"] = .str(nowIso(d.startedAt.addingTimeInterval(Double(lastMs) / 1000)))
            }
        }
        saveMeta()
    }

    // ---------------------------------------------------------------- 要約と単語登録（CONTRACTS.md 15章）

    /// 要約を作る：字幕・メモ・印をサーバーに送り、返ってきた要約を会議に入れる（字幕の文が、サーバー経由で Claude に送られる）
    func summarize(_ id: String) async throws {
        guard let api, let d = doc(id) else { throw AppError(message: "ログインしてください") }
        guard !d.visibleUtterances.isEmpty else { throw AppError(message: "字幕がないため、要約を作れません") }
        guard !summarizing.contains(id) else { return }
        summarizing.insert(id)
        defer { summarizing.remove(id) }
        let r: JSON
        do {
            r = try await api.send("POST", "/v1/summarize", json: d.summaryRequest(language: language), timeout: 180)
        } catch let e as APIError where e.status == 404 {
            throw AppError(message: "サーバーが古いため、要約を作れません")
        }
        guard !r["summary"].isNull else { throw AppError(message: "サーバーの応答に要約がありません") }
        mutate(id) { m in
            m.json["summary"] = r["text"]
            m.json["summaryData"] = r["summary"]
        }
    }

    /// 17.41 ボットの名前はサーバーのユーザー設定（全端末で同じ）。サーバーにあれば採る。まだなく、この iPhone で変えていれば送る
    func loadPrefs() async {
        guard let api, let r = try? await api.send("GET", "/v1/prefs") else { return }
        if let name = r["botName"].string {
            if name != botName {
                applyingRemotePrefs = true
                botName = name
                ud.set(name, forKey: "botName")
                applyingRemotePrefs = false
            }
        } else if !botName.trimmingCharacters(in: .whitespaces).isEmpty, botName != "myrec 録音" {
            _ = try? await api.send("PUT", "/v1/prefs", json: .obj(["botName": .str(botName.trimmingCharacters(in: .whitespaces))]))
        }
    }

    /// 17.41 ボットの名前を変えたら、少し待ってサーバーに書く（打っている途中では送らない）
    func pushBotName() {
        guard !applyingRemotePrefs else { return }
        botNamePush?.cancel()
        let name = botName.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, let api else { return }
        botNamePush = Task {
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            guard !Task.isCancelled else { return }
            _ = try? await api.send("PUT", "/v1/prefs", json: .obj(["botName": .str(name)]))
        }
    }

    func loadVocabulary() async {
        guard let api, let r = try? await api.send("GET", "/v1/vocabulary") else { return }
        let terms = r["terms"].array.compactMap(\.string)
        if terms != vocabulary {
            vocabulary = terms
            ud.set(terms, forKey: "vocabulary")
        }
    }

    func saveVocabulary(_ terms: [String]) async throws {
        guard let api else { throw AppError(message: "ログインしてください") }
        let r = try await api.send("PUT", "/v1/vocabulary", json: .obj(["terms": .arr(terms.map { .str($0) })]))
        vocabulary = r["terms"].array.compactMap(\.string)
        ud.set(vocabulary, forKey: "vocabulary")
    }

    // ---------------------------------------------------------------- 録音ボット

    /// 会議 URL に録音ボットを呼ぶ。新しい会議を作って返す
    func callBot(url raw: String, title: String? = nil, extra: [String: JSON] = [:]) async throws -> String {
        guard let api else { throw AppError(message: "ログインしてください") }
        let url = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard url.hasPrefix("https://") || url.hasPrefix("http://"), URL(string: url)?.host != nil else {
            throw AppError(message: "会議 URL を入力してください（https:// から始まる URL）")
        }
        let now = Date()
        let df = DateFormatter()
        df.dateFormat = "M/d HH:mm"
        let id = ulid(now: now)
        let sb = try await api.send("POST", "/v1/bots", json: .obj([
            "meetingId": .str(id), "meetingUrl": .str(url), "botName": .str(botName.isEmpty ? "myrec 録音" : botName),
            "chatMessage": .str("この会議は myrec で録音されています"),
        ]))
        var d = MeetingDoc.new(id: id, title: title ?? "会議 \(df.string(from: now))", meetingUrl: url, startedAt: now)
        for (k, v) in extra { d.json[k] = v }
        d.json["bot"] = .obj([
            "botId": sb["id"], "status": sb["status"], "events": .str("[]"), "recordingStartedUtc": .null, "recordingOffsetMs": .null,
            "error": sb["error"], "file": .null,
        ])
        create(d)
        return id
    }

    func leaveBot(_ id: String) async throws {
        guard let api, let botId = doc(id)?.botId else { return }
        do {
            try await api.send("POST", "/v1/bots/\(botId)/leave")
        } catch let e as APIError where e.status == 404 {
            throw AppError(message: "このボットはほかの端末から呼ばれたため、ここからは操作できません")
        }
        await checkBots()
    }

    /// この iPhone から呼んだボットの状態を確かめ、会議の文書に反映する。終わったら録音をクラウドに移す
    func checkBots() async {
        guard let api, !checkingBots else { return }
        checkingBots = true
        defer { checkingBots = false }
        for c in docs.values where !c.deleted {
            let d = MeetingDoc(json: c.doc)
            guard let botId = d.botId, let status = d.botStatus else { continue }
            let terminal = ["done", "failed", "none"].contains(status)
            if terminal && !(status == "done" && d.json["bot"]["file"].isNull && d.botError == nil) { continue }
            guard let sb = try? await api.send("GET", "/v1/bots/\(botId)") else { continue }
            var file = d.json["bot"]["file"]
            var note: JSON = .null
            if sb["status"].string == "done", sb["audioReady"].bool == true, file.isNull {
                do {
                    file = try await api.send("POST", "/v1/bots/\(botId)/archive", timeout: 300)["file"]
                } catch let e as APIError {
                    if e.code == "files_not_configured" { note = .str("録音は Recall に残っています（サーバーに R2 を設定すると保存できます）") }
                    else if e.status == 410 { note = .str("録音はすでに削除されています") }
                    else { continue }
                } catch { continue }
            }
            let started = sb["recordingStartedAt"].string
            let offset: JSON = parseIso(started).map { .num(($0.timeIntervalSince(d.startedAt) * 1000).rounded()) } ?? .null
            mutate(c.id) { m in
                guard m.botId == botId else { return }
                m.json["bot"]["status"] = sb["status"]
                m.json["bot"]["error"] = sb["error"].isNull ? note : sb["error"]
                m.json["bot"]["file"] = file
                m.json["bot"]["recordingStartedUtc"] = .from(started)
                m.json["bot"]["recordingOffsetMs"] = offset
                // 文字起こしのない会議は、ボットが終われば会議も終わり
                let st = sb["status"].string ?? ""
                if ["done", "failed"].contains(st), m.json["runs"].array.isEmpty, m.status == "active" { m.end() }
            }
        }
    }
}

let botStatusLabel: [String: String] = [
    "preparing": "準備中", "waiting": "入室待ち", "joined": "入室済み", "recording": "録音中",
    "ingesting": "録音を取り込み中", "done": "録音済み", "failed": "失敗",
]

/// 会議の一覧の 1 行に出すもの（会議が変わったときに 1 回だけ作る）
struct MeetingRowInfo: Identifiable, Equatable {
    var id: String
    var title: String
    var startedAt: Date
    var durationMin: Int?
    var status: String
    var botActive: Bool
    var botStatus: String?
    var snippet: String?

    init(_ m: MeetingDoc) {
        id = m.id
        title = m.title
        startedAt = m.startedAt
        durationMin = m.durationMin
        status = m.status
        botActive = m.botActive
        botStatus = m.botStatus
        // 一覧に出す要約の頭（要約の概要 ＞ 要約 ＞ 議事メモ）
        let raw = m.summary?.overview ?? m.summaryText ?? m.json["minutes"]["text"].string
        if let t = raw?.replacingOccurrences(of: "#", with: "").trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            snippet = String(t.replacingOccurrences(of: "\n", with: " ").prefix(120))
        }
    }
}

/// 会議の文書をファイルに書く係（画面の外の列で動く）。
/// 録音中は字幕が入るたびに文書が変わるので、2 秒ごとにまとめて書く（毎回まるごと書くと、長い会議ほど重くなる）
final class DocWriter: @unchecked Sendable {
    private let q = DispatchQueue(label: "myrec.io", qos: .utility)
    private let dir: URL
    private var pending: [String: Cached] = [:]
    private var scheduled = false

    init(dir: URL) { self.dir = dir }

    func save(_ c: Cached) {
        q.async {
            self.pending[c.id] = c
            if self.scheduled { return }
            self.scheduled = true
            self.q.asyncAfter(deadline: .now() + 2) { self.writeAll() }
        }
    }
    func remove(_ id: String, _ files: [URL]) {
        q.async {
            self.pending[id] = nil
            for f in files { try? FileManager.default.removeItem(at: f) }
        }
    }
    /// 待っている会議を書き終えてから、data を書く（同期の目印を、会議より先に残さない）
    func writeAfterDocs(_ data: Data, to url: URL) {
        q.async(qos: .userInitiated, flags: .enforceQoS) {
            self.writeAll()
            try? data.write(to: url, options: .atomic)
        }
    }
    /// 待っている分を今すぐ書き終える（アプリが裏に回るとき）
    func flush() { q.sync { writeAll() } }

    private func writeAll() {
        scheduled = false
        let all = pending
        pending = [:]
        for c in all.values {
            let obj: [String: Any] = ["id": c.id, "seq": c.seq, "doc": c.doc.any, "dirty": c.dirty, "deleted": c.deleted]
            if let d = try? JSONSerialization.data(withJSONObject: obj) {
                try? d.write(to: dir.appendingPathComponent("\(c.id).json"), options: .atomic)
            }
        }
    }
}

// ---------------------------------------------------------------- 録音・文字起こしの取り込み（17.90）

extension AppModel {
    /// 終わった会議として作る（Mac・ブラウザ版と同じ形）
    private func createPast(id: String, title: String, startedAt: Date, kind: String, engine: String, durationMs: Int, lines: [ImportLine], me: String?) {
        let now = nowIso()
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        var d = MeetingDoc.new(id: id, title: name.isEmpty ? "取り込んだ会議" : name, meetingUrl: nil, startedAt: startedAt)
        d.json["utterances"] = .arr(lines.map { l in
            let mine = me != nil && l.speaker == me
            var u: JSON = .obj([
                "id": .str(ulid()), "speaker": .str(mine ? "me" : "browser"), "startMs": .num(Double(l.startMs)), "endMs": .num(Double(max(l.endMs, l.startMs + 1))),
                "text": .str(l.text), "engine": .str(engine), "finalizedAt": .str(now), "revision": .num(0), "hiddenReason": .null,
            ])
            if let s = l.speaker, !mine { u["speakerName"] = .str(s) }
            return u
        })
        d.json["imported"] = .obj(["at": .str(now), "kind": .str(kind)])
        d.end(at: startedAt.addingTimeInterval(Double(durationMs) / 1000))
        create(d)
    }

    func importTranscript(_ p: ParsedTranscript, title: String, startedAt: Date, me: String?) throws -> String {
        guard !p.lines.isEmpty else { throw AppError(message: "取り込める発言がありません") }
        guard p.lines.count <= 20_000 else { throw AppError(message: "発言が多すぎます（20000 件まで）") }
        let id = ulid()
        createPast(id: id, title: title, startedAt: startedAt, kind: "text", engine: "import", durationMs: p.lines.map(\.endMs).max() ?? 0, lines: p.lines, me: me)
        return id
    }

    /// 録音のファイルを区切って、設定で選んだ方法で文字にする。全部できてから会議を作る（途中でやめたら何も残さない）
    func importAudio(_ file: URL, title: String, startedAt: Date, onProgress: @escaping (Double) -> Void) async throws -> String {
        let kind = engine, lang = language, hints = vocabulary, api = api
        if kind == .device, await Transcriber.requestSpeechPermission() == false {
            throw AppError(message: "音声認識が許可されていません。「設定」アプリの myrec で音声認識をオンにするか、myrec の設定で OpenAI を選んでください")
        }
        guard let reader = try? AudioFileReader(file) else { throw AppError(message: "この音声は読めませんでした。m4a・mp3・wav を試してください") }
        UIApplication.shared.isIdleTimerDisabled = true
        defer { UIApplication.shared.isIdleTimerDisabled = false }
        var lines: [ImportLine] = []
        while let segs = try await Task.detached(priority: .userInitiated, operation: { try reader.next() }).value {
            // OpenAI には 3 つずつ、iPhone 内蔵は 1 つずつ
            let width = kind == .server ? 3 : 1
            for from in stride(from: 0, to: segs.count, by: width) {
                try Task.checkCancellation()
                let part = Array(segs[from..<min(from + width, segs.count)])
                let texts = try await withThrowingTaskGroup(of: (Int, String).self) { g -> [String] in
                    for (i, s) in part.enumerated() {
                        g.addTask { (i, try await Transcriber.text(s.samples, kind: kind, api: api, language: lang, hints: hints)) }
                    }
                    var out = Array(repeating: "", count: part.count)
                    for try await (i, t) in g { out[i] = t.trimmingCharacters(in: .whitespacesAndNewlines) }
                    return out
                }
                for (s, t) in zip(part, texts) where t.contains(where: { $0.isLetter || $0.isNumber }) {
                    lines.append(ImportLine(startMs: s.startMs, endMs: s.endMs, text: t, speaker: nil))
                }
            }
            onProgress(reader.progress)
        }
        try Task.checkCancellation()
        guard !lines.isEmpty else { throw AppError(message: "この録音から文字を起こせませんでした") }
        let id = ulid()
        let ext = file.pathExtension.lowercased()
        let up = PendingUpload(meetingId: id, file: "rec-import.\(ext.isEmpty ? "m4a" : ext)")
        let dst = recDir.appendingPathComponent(id)
        try FileManager.default.createDirectory(at: dst, withIntermediateDirectories: true)
        try FileManager.default.copyItem(at: file, to: dst.appendingPathComponent(up.file))
        createPast(id: id, title: title, startedAt: startedAt, kind: "audio", engine: kind.rawValue, durationMs: reader.durationMs, lines: lines, me: nil)
        meta.uploads.append(up)
        saveMeta()
        return id
    }
}
