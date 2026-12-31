import AVFoundation
import XCTest
@testable import myrec

final class CoreTests: XCTestCase {
    private func tone(ms: Int, amp: Double) -> [Int16] {
        (0..<(vadSampleRate * ms / 1000)).map { i in Int16(amp * 32767 * sin(Double(i) * 2 * .pi * 220 / Double(vadSampleRate))) }
    }

    func testSegmenterCutsOnSilence() {
        var s = Segmenter()
        var evs: [VadEvent] = []
        evs += s.push(tone(ms: 500, amp: 0))
        evs += s.push(tone(ms: 1200, amp: 0.3))
        evs += s.push(tone(ms: 1000, amp: 0))
        evs += s.push(tone(ms: 900, amp: 0.3))
        evs += s.flush()
        let segs: [(Int, Int)] = evs.compactMap { if case .segment(let a, let b, _) = $0 { return (a, b) } else { return nil } }
        XCTAssertEqual(segs.count, 2)
        // 1 つ目は 500ms 付近から始まり、前後の余白を入れて 1.2 秒強
        XCTAssertTrue((300...520).contains(segs[0].0), "\(segs[0])")
        XCTAssertTrue((1250...1650).contains(segs[0].1 - segs[0].0), "\(segs[0])")
        XCTAssertGreaterThan(segs[1].0, 2500)
    }

    func testSegmenterDropsShortNoiseAndSplitsLongSpeech() {
        var s = Segmenter()
        var evs = s.push(tone(ms: 300, amp: 0)) + s.push(tone(ms: 60, amp: 0.3)) + s.push(tone(ms: 900, amp: 0))
        XCTAssertFalse(evs.contains { if case .segment = $0 { return true } else { return false } })
        evs = s.push(tone(ms: 32000, amp: 0.3)) + s.flush()
        let lens: [Int] = evs.compactMap { if case .segment(let a, let b, _) = $0 { return b - a } else { return nil } }
        XCTAssertEqual(lens.count, 3)
        XCTAssertTrue(lens.allSatisfy { $0 <= 15000 })
    }

    func testWavHeader() {
        let d = encodeWav([1, -2, 3])
        XCTAssertEqual(d.count, 50)
        XCTAssertEqual(String(data: d[0..<4], encoding: .ascii), "RIFF")
        XCTAssertEqual(d[40], 6)
    }

    func testJsonRoundTripKeepsUnknownFieldsAndIntegers() throws {
        let src = #"{"v":1,"meeting":{"id":"A","title":"t","meetingUrl":null,"startedAt":"2026-11-29T08:00:00.000Z","endedAt":null,"status":"active"},"summary":{"x":[1,2.5,true]},"utterances":[]}"#
        let j = try JSON.parse(Data(src.utf8))
        let back = try JSON.parse(j.data())
        XCTAssertEqual(j, back)
        XCTAssertEqual(back["summary"]["x"].array.count, 3)
        XCTAssertTrue(String(data: j.data(), encoding: .utf8)!.contains("\"v\":1"))
    }

    func testEditKeepsOldTextAsRevision() {
        var d = MeetingDoc.new(id: "M", title: "t", meetingUrl: nil, startedAt: Date())
        d.appendUtterance(id: "U1", startMs: 0, endMs: 1000, text: "こんにちわ", engine: "mac")
        d.editUtterance(id: "U1", text: "こんにちは")
        XCTAssertEqual(d.utterances[0].text, "こんにちは")
        XCTAssertEqual(d.utterances[0].revision, 1)
        XCTAssertEqual(d.json["revisions"].array[0]["text"].string, "こんにちわ")
        XCTAssertEqual(d.json["revisions"].array[0]["revision"].int, 0)
    }

    func testMergeKeepsBothSides() {
        var base = MeetingDoc.new(id: "M", title: "元の題名", meetingUrl: nil, startedAt: Date())
        base.appendUtterance(id: "U1", startMs: 0, endMs: 1000, text: "a", engine: "mac")
        var local = base
        local.appendUtterance(id: "U2", startMs: 2000, endMs: 3000, text: "手元で足した", engine: "mac")
        local.title = "手元の題名"
        var remote = base
        remote.editUtterance(id: "U1", text: "ほかの端末で直した")
        remote.json["summary"] = .str("要約")
        let m = MeetingDoc.merge(local: local, remote: remote)
        XCTAssertEqual(m.utterances.map(\.id), ["U1", "U2"])
        XCTAssertEqual(m.utterances[0].text, "ほかの端末で直した")
        XCTAssertEqual(m.title, "手元の題名")
        XCTAssertEqual(m.json["summary"].string, "要約")
        XCTAssertEqual(m.json["revisions"].array.count, 1)
    }

    func testHighlightSummaryAndReplace() throws {
        var d = MeetingDoc.new(id: "M", title: "商談", meetingUrl: nil, startedAt: Date())
        d.appendUtterance(id: "U1", startMs: 1000, endMs: 3000, text: "マイレックの見積もりを出します", engine: "mac")
        d.appendUtterance(id: "U2", startMs: 9000, endMs: 12000, text: "マイレックは標準プランで", engine: "mac")
        d.addHighlight(ms: 10000)
        XCTAssertEqual(d.highlights.count, 1)
        XCTAssertEqual(d.highlights[0].text, "マイレックは標準プランで")
        XCTAssertEqual(d.replaceAll("マイレック", with: "myrec"), 2)
        XCTAssertEqual(d.utterances.map(\.revision), [1, 1])
        XCTAssertEqual(d.utterances[0].text, "myrecの見積もりを出します")
        let req = d.summaryRequest(language: "ja-JP")
        XCTAssertEqual(req["utterances"].array.count, 2)
        XCTAssertEqual(req["highlights"].array[0]["ms"].int, 10000)
        d.json["summaryData"] = try JSON.parse(Data(#"{"v":1,"overview":"話した","decisions":[{"text":"標準プラン","ms":9000}],"issues":[],"todos":[{"text":"見積もり","owner":"自分","due":"金曜","ms":null}],"generatedAt":"2026-11-29T09:00:00.000Z","model":"mock","truncated":false}"#.utf8))
        let s = try XCTUnwrap(d.summary)
        XCTAssertEqual(s.decisions[0].ms, 9000)
        XCTAssertEqual(s.todos[0].who, "自分・金曜")
        XCTAssertNil(s.todos[0].ms)
        // 印は、ほかの端末のものと足し合わせる
        var other = d
        other.addHighlight(ms: 20000)
        XCTAssertEqual(MeetingDoc.merge(local: d, remote: other).highlights.count, 2)
    }

    func testEndFromElsewhereClosesOpenRunAtLastCaption() {
        let start = Date(timeIntervalSince1970: 1_700_000_000)
        let now = start.addingTimeInterval(86_400)
        func run(_ id: String, _ status: String) -> JSON {
            .obj(["id": .str(id), "status": .str(status), "stoppedMs": status == "stopped" ? .num(500) : .null,
                  "tracks": .arr([.obj(["id": .str("\(id)-t"), "kind": .str("mic"), "status": .str(status == "stopped" ? "stopped" : "running")])])])
        }
        // 放置された会議：最後の字幕の終わりで終える
        var d = MeetingDoc.new(id: "M", title: "t", meetingUrl: nil, startedAt: start)
        d.json["runs"] = .arr([run("R1", "stopped"), run("R2", "degraded")])
        d.appendUtterance(id: "U1", startMs: 1000, endMs: 90_000, text: "a", engine: "openai")
        d.appendUtterance(id: "U2", startMs: 2000, endMs: 3000, text: "b", engine: "openai")
        var noText = d
        d.endFromElsewhere(now: now)
        XCTAssertEqual(d.status, "ended")
        XCTAssertEqual(d.endedAt, start.addingTimeInterval(90))
        let runs = d.json["runs"].array
        XCTAssertEqual(runs[0]["stoppedMs"].int, 500)
        XCTAssertEqual(runs[1]["status"].string, "stopped")
        XCTAssertEqual(runs[1]["stoppedMs"].int, 90_000)
        XCTAssertEqual(runs[1]["tracks"].array[0]["status"].string, "stopped")
        // 字幕が無ければ開始時刻
        noText.json["utterances"] = .arr([])
        noText.endFromElsewhere(now: now)
        XCTAssertEqual(noText.endedAt, start)
        // 開いた回が無ければ今
        var closed = MeetingDoc.new(id: "M", title: "t", meetingUrl: nil, startedAt: start)
        closed.json["runs"] = .arr([run("R1", "stopped")])
        closed.endFromElsewhere(now: now)
        XCTAssertEqual(closed.endedAt, now)
    }

    func testUlidShapeAndOrder() {
        let a = ulid(now: Date(timeIntervalSince1970: 1_700_000_000))
        let b = ulid(now: Date(timeIntervalSince1970: 1_800_000_000))
        XCTAssertEqual(a.count, 26)
        XCTAssertLessThan(a, b)
    }
}

/// 17.85・17.88・17.90・17.91 で iPhone に足したもの
final class DigestAndImportTests: XCTestCase {
    private func doc(_ fields: [String: JSON]) -> MeetingDoc { MeetingDoc(json: .obj(fields)) }
    private let summary: JSON = .obj([
        "v": .num(1), "overview": .str("概要"), "decisions": .arr([.obj(["text": .str("決"), "ms": .num(1), "tentative": .bool(true)])]), "issues": .arr([]),
        "todos": .arr([.obj(["text": .str("送る"), "owner": .null, "due": .str("金曜"), "ms": .null])]), "generatedAt": .str("2026-12-29T02:00:00Z"), "model": .str("m"),
    ])

    func testTodosGoBackToSummaryAndItsText() {
        var d = doc(["summaryData": summary, "summary": .str("古い")])
        var t = d.todoItems[0]
        XCTAssertEqual(t.who, "金曜")
        t.done = true
        d.setTodo(d.todoItems[0], to: t)
        d.addTodo(" 電話する ")
        XCTAssertEqual(d.json["summary"].string, "概要\n\n【決まったこと】\n・決（要確認）\n\n【次にやること】\n・（済み）送る（金曜）\n・電話する")
        XCTAssertEqual(d.json["summaryData"]["todos"].array.map { $0["touched"].bool }, [true, true])
        // ほかの端末で並びが変わっていても、同じ文のものを直す。もうなければ何もしない
        let phone = d.todoItems[1]
        d.setTodo(d.todoItems[0], to: nil)
        d.setTodo(phone, to: nil)
        XCTAssertTrue(d.todoItems.isEmpty)
        d.setTodo(phone, to: phone)
        XCTAssertTrue(d.todoItems.isEmpty)
    }

    func testTodosGoToMinutesWhenThereAreMinutes() {
        let data: JSON = .obj(["purpose": .str("目的"), "decisions": .arr([.obj(["text": .str("A"), "at": .str("13:28")])]), "todos": .arr([.obj(["text": .str("送る"), "owner": .str("佐藤"), "due": .str("金曜")])]), "topics": .arr([]), "pending": .arr([]), "next": .str("")])
        var d = doc(["summaryData": summary, "minutes": .obj(["data": data, "text": .str("# 定例\n2026/12/29 10:00\n\n## 目的\n古い")])])
        d.addTodo("書く")
        XCTAssertEqual(d.json["minutes"]["text"].string, "# 定例\n2026/12/29 10:00\n\n## 目的\n目的\n\n## 決定事項\n1. A（13:28）\n\n## 宿題\n- [ ] 送る（佐藤・金曜）\n- [ ] 書く")
        XCTAssertEqual(d.json["summaryData"], summary)
    }

    func testHandWrittenTodosDoNotCountAsSummary() {
        var d = doc(["summary": .str("外から来た要約")])
        d.addTodo("書く")
        XCTAssertNil(d.summary)
        XCTAssertEqual(d.json["summary"].string, "外から来た要約")
        XCTAssertEqual(d.json["summaryData"]["manual"].bool, true)
        XCTAssertEqual(MeetingRowInfo(d).snippet, "外から来た要約")
    }

    func testMemoIsAppended() {
        XCTAssertEqual(appendedNote("", "\n下書き\n"), "下書き")
        XCTAssertEqual(appendedNote("自分の文 \n\n", "下書き"), "自分の文\n\n下書き")
    }

    func testParseTranscript() {
        let a = parseTranscript("山田 太郎  0:05\nおはようございます。\n\nSato  1:12\nよろしく お願いします。\n")
        XCTAssertEqual(a.lines, [ImportLine(startMs: 5000, endMs: 6500, text: "おはようございます。", speaker: "山田 太郎"), ImportLine(startMs: 72_000, endMs: 73_800, text: "よろしく お願いします。", speaker: "Sato")])
        let b = parseTranscript("[23:59:50] 自分：始めます。\n（中断 23:59:52–23:59:55）\n[00:00:10] 山田：どうぞ。\n")
        XCTAssertEqual(b.lines.map(\.startMs), [50_000, 70_000])
        XCTAssertEqual(b.clockStartMs, 86_340_000)
        let c = parseTranscript("山田：進めます。\n佐藤：はい。\n結論：来週 10:30 に決める\n山田：以上。\n佐藤：どうも")
        XCTAssertFalse(c.timed)
        XCTAssertEqual(c.speakers, ["山田", "佐藤"])
    }

    /// 1〜3 秒と 5〜7 秒に音がある 8 秒の録音
    private func makeAudio(_ name: String, _ settings: [String: Any]) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString)-\(name)")
        let f = try AVAudioFile(forWriting: url, settings: settings)
        let rate = f.processingFormat.sampleRate, n = AVAudioFrameCount(rate * 8)
        let b = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: n))
        b.frameLength = n
        for ch in 0..<Int(f.processingFormat.channelCount) {
            let p = try XCTUnwrap(b.floatChannelData)[ch]
            for i in 0..<Int(n) {
                let t = Double(i) / rate
                p[i] = (1..<3).contains(t) || (5..<7).contains(t) ? Float(0.3 * sin(t * 1500)) : 0
            }
        }
        try f.write(from: b)
        return url
    }

    func testAudioFileReaderCutsM4aAndWav() throws {
        for (name, settings) in [
            ("a.m4a", [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 44_100, AVNumberOfChannelsKey: 2] as [String: Any]),
            ("a.wav", [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false]),
        ] {
            let url = try makeAudio(name, settings)
            defer { try? FileManager.default.removeItem(at: url) }
            let r = try AudioFileReader(url)
            XCTAssertTrue((7_900...8_200).contains(r.durationMs), "\(name) \(r.durationMs)")
            var segs: [Recorder.Segment] = []
            while let s = try r.next() { segs += s }
            XCTAssertEqual(segs.count, 2, name)
            XCTAssertTrue((700...1_100).contains(segs[0].startMs), "\(name) \(segs[0].startMs)")
            XCTAssertTrue((4_700...5_100).contains(segs[1].startMs), "\(name) \(segs[1].startMs)")
            XCTAssertEqual(r.progress, 1, accuracy: 0.01)
        }
        let bad = FileManager.default.temporaryDirectory.appendingPathComponent("bad.m4a")
        try Data("音ではない".utf8).write(to: bad)
        XCTAssertThrowsError(try AudioFileReader(bad))
    }

    /// 手元のサーバー（mock）を相手に、録音のファイルを取り込んでクラウドまで届くか。渡さなければ飛ばす
    @MainActor
    func testImportAudioReachesServer() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["MYREC_SERVER"], let password = env["MYREC_PASSWORD"] else { throw XCTSkip("MYREC_SERVER がありません") }
        let url = try makeAudio("b.m4a", [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 44_100, AVNumberOfChannelsKey: 1])
        defer { try? FileManager.default.removeItem(at: url) }
        let m = AppModel()
        try await m.login(server: server, email: "", password: password)
        let before = m.engine
        m.engine = .server
        defer { m.engine = before }
        let id = try await m.importAudio(url, title: "取り込んだ録音", startedAt: Date(timeIntervalSince1970: 1_790_000_000)) { _ in }
        XCTAssertEqual(m.doc(id)?.visibleUtterances.count, 2)
        XCTAssertEqual(m.doc(id)?.json["imported"]["kind"].string, "audio")
        XCTAssertTrue(m.hasAudio(id))
        for _ in 0..<40 where m.doc(id)?.audioFile == nil {
            await m.sync()
            try await Task.sleep(nanoseconds: 500_000_000)
        }
        XCTAssertEqual(m.doc(id)?.audioFile, "rec-import.m4a")
        XCTAssertGreaterThan(m.docs[id]?.seq ?? 0, 0, "録音より先に、会議がサーバーに届いている")
        let (data, _) = try await URLSession.shared.data(from: try await m.playbackURL(id))
        XCTAssertGreaterThan(data.count, 10_000)
        m.deleteMeeting(id)
        await m.sync()
    }
}

/// 同期の目印（meta.json）は、会議の文書を書き終えてから残す。逆だと、その間にアプリが落ちたとき会議が一覧から消えたままになる
final class DocWriterTests: XCTestCase {
    func testSyncMarkIsWrittenAfterDocs() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let w = DocWriter(dir: dir)
        for i in 0..<100 { w.save(Cached(id: "m\(i)", seq: i, doc: .obj(["t": .str("会議")]), dirty: false, deleted: false)) }
        let mark = dir.appendingPathComponent("meta")
        w.writeAfterDocs(Data("{}".utf8), to: mark)
        // 会議は 2 秒まとめてから書く。目印が見えた時点で、もう全部あること
        let end = Date().addingTimeInterval(10)
        while !FileManager.default.fileExists(atPath: mark.path), Date() < end { usleep(1_000) }
        let files = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        XCTAssertTrue(files.contains("meta"))
        XCTAssertEqual(files.filter { $0.hasSuffix(".json") }.count, 100)
    }
}

final class FeatureTests: XCTestCase {
    func testPrepImagesDoNotBecomeAgendaItemsOrAiText() {
        let ref = "![画像](myrec-prep:image_01)"
        let agenda = "・**見積もり**\n\(ref)\n- [ ] \(ref)\n## \(ref)\n金額\(ref)は-10万円"
        let files: [JSON] = [
            .obj(["id": .str("image_01"), "name": .str("社内.png"), "ai": .bool(false)]),
            .obj(["id": .str("public_1"), "name": .str("見積.pdf"), "ai": .bool(true)])
        ]
        let doc: JSON = .obj(["prep": .obj(["agenda": .str(agenda), "premises": .str("詳細\n\(ref)"), "files": .arr(files)])])
        XCTAssertEqual(prepTextLines(agenda), ["・**見積もり**", "金額は-10万円"])
        let notes = aiNotes(doc).string ?? ""
        XCTAssertTrue(notes.contains("- **見積もり**\n- 金額は-10万円"))
        XCTAssertTrue(notes.contains("詳細"))
        XCTAssertFalse(notes.contains("myrec-prep"))
        XCTAssertFalse(notes.contains("社内.png"))
        XCTAssertEqual(aiPrepFiles(doc).array.map { $0["id"].string }, ["public_1"])
        XCTAssertEqual(aiNotes(.obj(["prep": .obj(["agenda": .str(ref), "premises": .str(ref)])])), .null)
        XCTAssertEqual(stripPrepImages("![画像](https://example.test/image)"), "![画像](https://example.test/image)")
    }

    func testMeetingPrepKeepsNewTextAndRemovesOnlyTheSelectedFile() throws {
        let initial: JSON = .obj(["id": .str("image_01"), "ai": .bool(false)])
        let uploaded: JSON = .obj(["id": .str("image_02"), "ai": .bool(false)])
        let first = "![画像](myrec-prep:image_01)", second = "![画像](myrec-prep:image_02)"
        var m = MeetingDoc.new(id: "M", title: "会議", meetingUrl: nil, startedAt: Date())
        XCTAssertNil(meetingPrep(agenda: "  ", premises: "", files: []))
        let event = try XCTUnwrap(meetingPrep(agenda: "当初\(first)", premises: "", files: [initial]))
        m.json["prep"] = event
        m.json["prep"]["extra"] = .str("残す")
        m.updatePrep(premises: "転送中に入力\(first)")
        m.updatePrep(adding: uploaded)
        m.updatePrep(agenda: "見積もり\(first)\(second)")
        XCTAssertEqual(m.json["prep"]["files"].array.last?["meetingUpload"].bool, true)
        XCTAssertEqual(m.json["prep"]["premises"].string, "転送中に入力\(first)")
        m.updatePrep(removing: "image_01")
        XCTAssertEqual(m.json["prep"]["agenda"].string, "見積もり\(second)")
        XCTAssertEqual(m.json["prep"]["premises"].string, "転送中に入力")
        XCTAssertEqual(m.json["prep"]["files"].array.count, 1)
        XCTAssertEqual(m.json["prep"]["extra"].string, "残す")
        XCTAssertEqual(event["files"].array, [initial])
        XCTAssertEqual(event["agenda"].string, "当初\(first)")
    }

    func testInlineImageNamesAndSignedPath() throws {
        let name = try prepImageName("撮影.heic", data: Data([255, 216, 255]))
        XCTAssertEqual(name, "撮影.jpg")
        XCTAssertEqual(try prepImageName("資料", data: Data("GIF89a".utf8)), "資料.gif")
        XCTAssertEqual(try prepImageName("写真", data: Data("RIFF1234WEBP".utf8)), "写真.webp")
        let png = try prepImageName(String(repeating: "😀", count: 100), data: Data([137, 80, 78, 71, 13, 10, 26, 10]))
        XCTAssertTrue(png.hasSuffix(".png"))
        XCTAssertLessThanOrEqual(png.utf16.count, 120)
        XCTAssertThrowsError(try prepImageName("画像.png", data: Data("文書".utf8)))
        for id in ["../a_bcdef", "short", "abcdefg\n", String(repeating: "a", count: 41)] { XCTAssertFalse(validPrepFileID(id)) }
        let base = try XCTUnwrap(URL(string: "https://example.test"))
        let path = "/v1/files/preps/user_1/IMAGE-01?test=1"
        let url = try prepResourceURL(base: base, path: path, userId: "user_1", fileId: "IMAGE-01")
        XCTAssertEqual(url.host, base.host)
        XCTAssertThrowsError(try prepResourceURL(base: base, path: path, userId: "other", fileId: "IMAGE-01"))
        XCTAssertThrowsError(try prepResourceURL(base: base, path: path, userId: "user_1", fileId: "IMAGE-02"))
        XCTAssertThrowsError(try prepResourceURL(base: base, path: "//outside.test" + path, userId: "user_1", fileId: "IMAGE-01"))
    }

    @MainActor
    func testPrepWritesFinishInOrderBeforeReopening() async {
        var order: [String] = []
        let key = UUID().uuidString
        PrepWrites.enqueue(key) {
            try await Task.sleep(for: .milliseconds(10))
            order.append("本文")
        }
        PrepWrites.enqueue(key) {
            order.append("画像")
            throw AppError(message: "試験")
        }
        PrepWrites.enqueue(key) { order.append("追記") }
        await PrepWrites.wait(for: [key])
        XCTAssertEqual(order, ["本文", "画像", "追記"])
    }

    func testAiNotesCombinesPrepAndNotes() {
        let doc: JSON = .obj(["prep": .obj(["agenda": .str("見積もり\n・導入時期"), "premises": .str("予算は300万円")]), "notes": .str("自分用")])
        let n = aiNotes(doc).string ?? ""
        XCTAssertTrue(n.contains("- 見積もり\n- 導入時期"), n)
        XCTAssertTrue(n.contains("予算は300万円"))
        XCTAssertTrue(n.contains("【利用者のメモ】\n自分用"))
        XCTAssertEqual(aiNotes(.obj([:])), .null)
        XCTAssertEqual(aiNotes(.obj(["notes": .str("だけ")])).string, "だけ")
    }

    func testHtmlNotesBecomeText() {
        let h = "<blockquote>日時：12/4（金）14:00~14:30<br>meet url: https://meet.google.com/uzc-cfgu-uun</blockquote><p>cc <a href=\"https://x.example\">@清口 誠</a> &amp; 皆さま</p>"
        XCTAssertEqual(htmlToText(h), "日時：12/4（金）14:00~14:30\nmeet url: https://meet.google.com/uzc-cfgu-uun\ncc @清口 誠 & 皆さま")
        XCTAssertEqual(htmlToText("ふつうの文 a<b"), "ふつうの文 a<b")
    }

    func testGEventParsesTimedAndAllDay() throws {
        let timed = try XCTUnwrap(GEvent(.obj([
            "id": .str("g:a|c|e1"), "calendarId": .str("g:a|c"), "title": .str("定例"), "start": .str("2026-12-03T01:00:00.000Z"), "end": .str("2026-12-03T02:00:00.000Z"),
            "allDay": .bool(false), "attendees": .arr([.obj(["name": .str("佐藤"), "email": .str("s@x.example"), "response": .str("needsAction")])]),
            "organizerIsSelf": .bool(false), "myResponse": .str("needsAction"), "uid": .str("u1"), "url": .str("https://meet.google.com/abc-defg-hij"),
        ])))
        XCTAssertEqual(timed.end.timeIntervalSince(timed.start), 3600)
        XCTAssertEqual(timed.attendees.first?.response, "needsAction")
        XCTAssertEqual(timed.link["uid"].string, "u1")
        // 終日は、この端末の日付の 0 時
        let allDay = try XCTUnwrap(GEvent(.obj(["id": .str("x"), "calendarId": .str("c"), "start": .str("2026-12-04T00:00:00"), "end": .str("2026-12-05T00:00:00"), "allDay": .bool(true)])))
        let c = Calendar.current.dateComponents([.year, .month, .day, .hour], from: allDay.start)
        XCTAssertEqual([c.year, c.month, c.day, c.hour], [2026, 12, 4, 0])
        XCTAssertNil(GEvent(.obj(["title": .str("ID なし")])))
    }
}

/// 17.78 共有用にコピーの文。app/ui/test/event-share.test.mjs と同じ結果になるか
final class EventShareTests: XCTestCase {
    private let meet = "https://meet.google.com/abc-defg-hij"

    /// 手元の時刻で作る（どの時間帯・暦で流しても同じ結果になる）
    private func at(_ y: Int, _ m: Int, _ d: Int, _ h: Int = 0, _ min: Int = 0) -> Date {
        Calendar(identifier: .gregorian).date(from: DateComponents(year: y, month: m, day: d, hour: h, minute: min))!
    }

    private func share(_ fields: [String: JSON] = [:], start: Date? = nil, end: Date? = nil, allDay: Bool = false) throws -> String {
        let s = start ?? at(2026, 12, 24, 14), en = end ?? at(2026, 12, 24, 15)
        let base: [String: JSON] = ["id": .str("e"), "calendarId": .str("c"), "title": .str("週次定例"), "start": .str(nowIso(s)), "end": .str(nowIso(en))]
        var e = try XCTUnwrap(GEvent(.obj(base.merging(fields) { $1 })))
        // 終日の JSON は日付だけを読むので、23:59 で終わる形も試せるよう、日時は直に入れる
        e.allDay = allDay
        e.start = s
        e.end = en
        return eventShareText(e, now: at(2026, 12, 22, 12))
    }

    private func line(_ text: String, _ i: Int) -> String { text.components(separatedBy: "\n")[i] }

    func testMeetHasFourLines() throws {
        XCTAssertEqual(try share(["url": .str(meet), "location": .str("会議室A")]), "週次定例\n12/24（木）14:00〜15:00\nGoogle Meet：\(meet)\n場所：会議室A")
    }

    func testOtherURLIsUnchanged() throws {
        let url = "https://zoom.example/j/123?pwd=a%20b.1&authuser=x"
        XCTAssertEqual(try share(["url": .str(url)]), "週次定例\n12/24（木）14:00〜15:00\n会議 URL：\(url)")
    }

    func testMissingTitleURLAndLocation() throws {
        XCTAssertEqual(try share(["title": .str("")]), "（題名なし）\n12/24（木）14:00〜15:00")
        XCTAssertEqual(try share(["url": .str("javascript:alert(1)")]), try share())
        XCTAssertEqual(try share(["title": .str("定例"), "url": .null]), "定例\n12/24（木）14:00〜15:00")
    }

    func testRemovesOnlyMeetAuthuser() throws {
        XCTAssertEqual(line(try share(["url": .str("\(meet)?authuser=me@example.test")]), 2), "Google Meet：\(meet)")
        XCTAssertEqual(line(try share(["url": .str("\(meet)?hs=1&authuser=me%40example.test&pli=1#x")]), 2), "Google Meet：\(meet)?hs=1&pli=1#x")
    }

    func testTimesAreTwoDigitsAndOvernightHasBothDates() throws {
        XCTAssertEqual(line(try share(start: at(2026, 12, 24, 9, 30), end: at(2026, 12, 24, 10, 5)), 1), "12/24（木）09:30〜10:05")
        XCTAssertEqual(line(try share(start: at(2026, 12, 24, 23), end: at(2026, 12, 25, 1)), 1), "12/24（木）23:00〜12/25（金）01:00")
    }

    func testAllDay() throws {
        func day(_ end: Date) throws -> String { line(try share(start: at(2026, 12, 24), end: end, allDay: true), 1) }
        XCTAssertEqual(try day(at(2026, 12, 25)), "12/24（木）終日")
        XCTAssertEqual(try day(at(2026, 12, 24, 23, 59)), "12/24（木）終日")
        XCTAssertEqual(try day(at(2026, 12, 24)), "12/24（木）終日")
        XCTAssertEqual(try day(at(2026, 12, 27)), "12/24（木）〜12/26（土）終日")
        XCTAssertEqual(try day(at(2026, 12, 26, 23, 59)), "12/24（木）〜12/26（土）終日")
    }

    func testOtherYearHasYear() throws {
        XCTAssertEqual(line(try share(start: at(2027, 1, 5, 10), end: at(2027, 1, 5, 11)), 1), "2027/1/5（火）10:00〜11:00")
        XCTAssertEqual(line(try share(start: at(2026, 12, 31, 23), end: at(2027, 1, 1, 1)), 1), "12/31（木）23:00〜2027/1/1（金）01:00")
    }

    func testLocationWithMeetingURLIsOmitted() throws {
        for location in [meet, "会議室A / \(meet)", "\(meet)?authuser=me@example.test"] {
            XCTAssertFalse(try share(["url": .str(meet), "location": .str(location)]).contains("場所"), location)
        }
        XCTAssertTrue(try share(["location": .str("会議室A")]).hasSuffix("\n場所：会議室A"))
    }

    func testAttendeesAndNotesAreNotShared() throws {
        let text = try share(["url": .str(meet), "notes": .str("社外秘のメモ"), "attendees": .arr([.obj(["name": .str("山田"), "email": .str("guest@example.test")])])])
        for s in ["山田", "@", "社外秘"] { XCTAssertFalse(text.contains(s), s) }
    }
}

/// 重さの直し：速い JSON の読み方が、前の読み方と同じ中身になるか・どれだけ速いか
final class SpeedTests: XCTestCase {
    private func bigDoc(_ n: Int) -> Data {
        var utts: [JSON] = []
        for i in 0..<n {
            utts.append(.obj(["id": .str("u\(i)"), "speaker": .str("me"), "startMs": .num(Double(i * 1000)), "endMs": .num(Double(i * 1000 + 900)),
                              "text": .str("これは \(i) 番目の発言です。テアトルの件について話しました。"), "engine": .str("device"), "revision": .num(0), "hiddenReason": .null, "final": .bool(true)]))
        }
        let doc = JSON.obj(["v": .num(1), "meeting": .obj(["id": .str("m1"), "title": .str("定例"), "startedAt": .str("2026-12-03T01:00:00.000Z"), "endedAt": .null, "status": .str("ended")]),
                            "utterances": .arr(utts), "summaryData": .obj(["overview": .str("概要"), "decisions": .arr([]), "truncated": .bool(false)])])
        return doc.data()
    }

    func testFastParseMatchesCodable() throws {
        let d = bigDoc(50)
        let old = try JSONDecoder().decode(JSON.self, from: d)
        let new = try JSON.parse(d)
        XCTAssertEqual(old, new)
        XCTAssertEqual(new["utterances"].array[3]["final"], .bool(true))
        XCTAssertEqual(new["utterances"].array[3]["startMs"].int, 3000)
        XCTAssertEqual(try JSON.parse(Data("[true, 0, 1, false, null]".utf8)), .arr([.bool(true), .num(0), .num(1), .bool(false), .null]))
    }

    func testFastParseIsFaster() throws {
        let d = bigDoc(3000)
        var t = Date()
        for _ in 0..<3 { _ = try JSONDecoder().decode(JSON.self, from: d) }
        let old = Date().timeIntervalSince(t)
        t = Date()
        for _ in 0..<3 { _ = try JSON.parse(d) }
        let new = Date().timeIntervalSince(t)
        print("SPEED parse old=\(String(format: "%.3f", old))s new=\(String(format: "%.3f", new))s x\(String(format: "%.1f", old / max(new, 0.0001)))")
        XCTAssertLessThan(new, old)
    }

    func testDurationWithoutSorting() {
        let m = MeetingDoc(json: .obj(["meeting": .obj(["id": .str("x"), "startedAt": .str("2026-12-03T01:00:00.000Z")]),
                                       "utterances": .arr([.obj(["id": .str("b"), "startMs": .num(120_000), "endMs": .num(180_000)]), .obj(["id": .str("a"), "startMs": .num(0), "endMs": .num(5000)])])]))
        XCTAssertEqual(m.durationMin, 3)
        XCTAssertEqual(MeetingRowInfo(m).durationMin, 3)
    }

    /// 17.40 Meet はその予定のアカウントで入る
    func testJoinURLAddsAuthuserForMeetOnly() {
        XCTAssertEqual(joinURL("https://meet.google.com/abc-defg-hij", "a@example.com"), "https://meet.google.com/abc-defg-hij?authuser=a@example.com")
        XCTAssertEqual(joinURL("https://meet.google.com/abc-defg-hij?authuser=1", "a@example.com"), "https://meet.google.com/abc-defg-hij?authuser=1")
        XCTAssertEqual(joinURL("https://zoom.us/j/123", "a@example.com"), "https://zoom.us/j/123")
        XCTAssertEqual(joinURL("https://meet.google.com/abc-defg-hij", nil), "https://meet.google.com/abc-defg-hij")
    }

    /// カレンダーの重さの直し：予定と記録の結び付きを表で引いても、前の（全部の会議を見る）引き方と同じ答えになるか・どれだけ速いか
    func testCalendarLinksMatchLinearScan() throws {
        let base = parseIso("2026-12-01T00:00:00.000Z")!
        var ms: [MeetingDoc] = []
        for i in 0..<800 {
            let at = base.addingTimeInterval(Double(i) * 37 * 60)
            var ev: JSON = .null
            switch i % 5 {
            case 0: ev = .obj(["uid": .str("u\(i % 40)"), "id": .str("e\(i)")])
            case 1: ev = .obj(["id": .str("e\(i % 50)")])
            case 2: ev = .obj(["uid": .str("u\(i % 40)"), "detached": .bool(true)])
            default: break
            }
            ms.append(MeetingDoc(json: .obj(["meeting": .obj(["id": .str("m\(i)"), "startedAt": .str(nowIso(at))]), "calendarEvent": ev])))
        }
        ms.sort { $0.startedAt > $1.startedAt }
        var events: [GEvent] = []
        for k in 0..<200 {
            let s = base.addingTimeInterval(Double(k) * 113 * 60)
            events.append(try XCTUnwrap(GEvent(.obj(["id": .str("e\(k % 70)"), "calendarId": .str("c"), "title": .str("t"), "uid": k % 3 == 0 ? .str("u\(k % 60)") : .null,
                                                    "start": .str(nowIso(s)), "end": .str(nowIso(s.addingTimeInterval(Double(15 + k % 4 * 30) * 60))), "allDay": .bool(k % 17 == 0)]))))
        }
        // 前の引き方
        func linear(_ e: GEvent) -> String? {
            if let m = ms.first(where: { d in
                let l = d.json["calendarEvent"]
                guard l["detached"].bool != true else { return false }
                return (l["uid"].string != nil && l["uid"].string == e.uid) || l["id"].string == e.id
            }) { return m.id }
            if e.allDay { return nil }
            return ms.first { d in d.json["calendarEvent"].isNull && d.startedAt >= e.start.addingTimeInterval(-600) && d.startedAt < e.end }?.id
        }
        var t = Date()
        let old = events.map(linear)
        let tOld = Date().timeIntervalSince(t)
        t = Date()
        let links = CalendarLinks(ms, starts: ms.map(\.startedAt))
        let new = events.map { e in links.index(for: e).map { ms[$0].id } }
        let tNew = Date().timeIntervalSince(t)
        XCTAssertEqual(old, new)
        XCTAssertGreaterThan(new.compactMap { $0 }.count, 50)
        print("SPEED calendar links old=\(String(format: "%.4f", tOld))s new=\(String(format: "%.4f", tNew))s (表を作る時間も込み) x\(String(format: "%.0f", tOld / max(tNew, 0.00001)))")
        XCTAssertLessThan(tNew, tOld)
    }

    /// 17.83 場所は Google マップの検索、URL が入っていればその URL を開く
    func testLocationURL() {
        XCTAssertEqual(locationURL(" 八重洲1-5 A&B+C ")?.absoluteString, "https://www.google.com/maps/search/?api=1&query=%E5%85%AB%E9%87%8D%E6%B4%B21-5%20A%26B%2BC")
        XCTAssertEqual(locationURL("Zoom（https://example.zoom.us/j/1?pwd=a）")?.absoluteString, "https://example.zoom.us/j/1?pwd=a")
        XCTAssertEqual(locationURL("javascript:alert(1)")?.host, "www.google.com")
        XCTAssertNil(locationURL("  "))
    }
}

import SwiftUI
import UIKit
import WebKit

extension CoreTests {
    /// 同梱したエディタの入力欄から実際の Coordinator を通し、保存した本文と画像を開き直す。
    @MainActor
    func testBundledPrepEditorRoundTrip() async throws {
        _ = try XCTUnwrap(Bundle.main.url(forResource: "PrepEditor", withExtension: "html"))
        let png = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { context in
            UIColor.green.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 2, height: 2))
        }
        let source = try XCTUnwrap(URL(string: "data:image/png;base64," + png.base64EncodedString()))
        let imageID = "test_img_01"
        let reference = "![画像](myrec-prep:\(imageID))"
        let file: JSON = .obj(["id": .str(imageID), "name": .str("test.png"), "type": .str("image/png")])
        final class Draft {
            var text = "検討"
            var uploads = 0
            var sources: [String] = []
        }
        let draft = Draft()
        let text = Binding<String>(get: { draft.text }, set: { draft.text = $0 })
        func field(_ files: [JSON]) -> PrepRichEditor {
            PrepRichEditor(text: text, label: "議題", files: files, maxLength: 8000, addImage: { name, bytes in
                XCTAssertEqual(name, "test.png")
                XCTAssertEqual(bytes, png)
                draft.uploads += 1
                return file
            }, imageURL: { id in
                XCTAssertEqual(id, imageID)
                draft.sources.append(id)
                return source
            })
        }

        let coordinator = field([]).makeCoordinator()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addScriptMessageHandler(coordinator, contentWorld: .page, name: "prep")
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 360, height: 248), configuration: config)
        web.navigationDelegate = coordinator
        defer { PrepRichEditor.dismantleUIView(web, coordinator: coordinator) }

        // WebKit は別プロセスで描画する。固定の待ち時間を置かず、条件が整ったら次へ進む。
        func waitFor(_ step: String, until ready: () async throws -> Bool) async throws {
            let deadline = ContinuousClock.now.advanced(by: .seconds(8))
            repeat {
                if try await ready() { return }
                try await Task.sleep(for: .milliseconds(40))
            } while ContinuousClock.now < deadline
            throw NSError(domain: "PrepEditor", code: 1, userInfo: [NSLocalizedDescriptionKey: step + "が完了しませんでした"])
        }
        coordinator.load(web)
        try await waitFor("初期本文の表示") {
            guard !web.isLoading, web.url?.absoluteString == "about:blank" else { return false }
            return try await web.evaluateJavaScript("""
                document.querySelector('[role="textbox"][aria-label="議題"] p')?.textContent === '検討'
                """) as? Bool == true
        }
        _ = try await web.evaluateJavaScript("""
            const line = document.querySelector('[role="textbox"] p');
            line.firstChild.appendData('事項');
            line.textContent;
            """)
        try await waitFor("本文の保存") { draft.text == "検討事項" }

        _ = try await web.callAsyncJavaScript("""
            const data = new DataTransfer();
            const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
            data.items.add(new File([bytes], 'test.png', {type:'image/png'}));
            const input = document.querySelector('input[type=file]');
            input.files = data.files;
            return input.dispatchEvent(new Event('change', {bubbles:true}));
            """, arguments: ["encoded": png.base64EncodedString()], in: nil, in: .page)
        try await waitFor("画像参照の保存") { draft.text.contains(reference) }
        let saved = draft.text
        XCTAssertEqual(saved.replacingOccurrences(of: reference, with: ""), "検討事項")
        XCTAssertEqual(saved.components(separatedBy: reference).count, 2)

        // SwiftUI が資料一覧の変更を通知したときと同じ経路で反映する。
        coordinator.field = field([file])
        coordinator.update(web)
        func imageVisible() async throws -> Bool {
            try await web.evaluateJavaScript("""
                (() => {
                    const body = document.querySelector('[role="textbox"]');
                    const img = body?.querySelector('[data-prep-image="test_img_01"] img');
                    return !!img && img.complete && img.naturalWidth > 0 && img.alt === 'test.png'
                        && body.textContent.includes('検討事項') && !body.textContent.includes('myrec-prep:');
                })()
                """) as? Bool == true
        }
        try await waitFor("挿入した画像の表示", until: imageVisible)
        XCTAssertEqual(draft.sources, [imageID])
        coordinator.load(web)
        try await waitFor("保存した本文と画像の再表示") {
            guard draft.sources.count >= 2, !web.isLoading else { return false }
            return try await imageVisible()
        }
        XCTAssertEqual(draft.text, saved)
        XCTAssertEqual(draft.sources, [imageID, imageID])
        XCTAssertEqual(draft.uploads, 1)
    }
}
