import XCTest
@testable import myrec

/// 17.104 対面の同時翻訳：順番・遅れ・つなぎ・上限。通信も画面も使わない
final class TalkBoardTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    private func at(_ s: Double) -> Date { t0.addingTimeInterval(s) }

    /// 区間ができて、すぐ文字になった
    private func say(_ b: inout TalkBoard, _ id: String, _ lang: TalkLang, _ startMs: Int, _ text: String, _ s: Double = 0) {
        b.begin(id: id, lang: lang, startMs: startMs, endMs: startMs + 900, now: at(s))
        b.heard(id: id, text: text, now: at(s))
    }
    private func row(_ b: TalkBoard, _ id: String) -> TalkRow? { b.rows.first { $0.id == id } }

    func testRequestShapeAndContext() throws {
        var b = TalkBoard()
        say(&b, "a", .ja, 0, String(repeating: "長", count: 151))
        say(&b, "b", .en, 1000, "Is that per person?")
        say(&b, "c", .ja, 2000, "はい、\u{202E}一人あたりです")
        let a = try XCTUnwrap(b.next(now: t0))
        let e = try XCTUnwrap(b.next(now: t0))
        XCTAssertEqual([a.id, e.id], ["a", "b"])
        XCTAssertNil(b.next(now: t0), "同時 2 件まで")
        XCTAssertEqual(e.request.context, [], "150 文字を超える文は文脈に入れない")
        b.finish(id: "a", reply: .ok("Long."), now: t0)
        let c = try XCTUnwrap(b.next(now: t0))
        XCTAssertEqual(c.request.json["from"].string, "ja")
        XCTAssertEqual(c.request.json["to"].string, "en")
        XCTAssertEqual(c.request.json["text"].string, "はい、一人あたりです")
        XCTAssertEqual(c.request.json["continuing"].bool, true)
        XCTAssertEqual(c.request.json["context"].array, [.obj(["lang": .str("en"), "text": .str("Is that per person?")])])
        XCTAssertFalse(e.request.continuing)
        XCTAssertEqual(Set([a, e, c].map(\.request.requestId)).count, 3)
        guard case .obj(let o) = c.request.json else { return XCTFail() }
        XCTAssertEqual(Set(o.keys), ["requestId", "from", "to", "text", "continuing", "context"])
    }

    func testLateRepliesKeepOrderAndDoNotTouchNewerSentence() throws {
        var b = TalkBoard()
        // 後の区間が先に文字になる
        b.begin(id: "a", lang: .ja, startMs: 0, endMs: 900, now: t0)
        say(&b, "b", .ja, 1000, "二つ目です。")
        XCTAssertNil(b.next(now: at(1)), "前の区間が文字になるのを少し待つ")
        b.heard(id: "a", text: "一つ目です。", now: at(1))
        XCTAssertEqual(b.next(now: at(1))?.id, "a")
        XCTAssertNil(b.next(now: at(1)), "同じ言語は 1 件ずつ")
        say(&b, "c", .en, 2000, "Third.", 1)
        XCTAssertEqual(b.next(now: at(1))?.id, "c")
        b.finish(id: "c", reply: .ok("三つ目。"), now: at(2))
        b.finish(id: "a", reply: .ok("First."), now: at(3))
        b.finish(id: "a", reply: .ok("遅れて 2 回目"), now: at(3))
        XCTAssertEqual(b.rows.map(\.id), ["a", "b", "c"])
        XCTAssertEqual(b.shown.current?.text(on: .ja), "三つ目。")
        XCTAssertEqual(b.shown.current?.text(on: .en), "Third.")
        XCTAssertEqual(b.shown.previous?.id, "b")
        XCTAssertEqual(row(b, "a")?.translated, "First.")
    }

    func testSlowRecognitionDoesNotHoldForever() {
        var b = TalkBoard()
        b.begin(id: "a", lang: .ja, startMs: 0, endMs: 900, now: t0)
        say(&b, "b", .ja, 1000, "二つ目です。")
        XCTAssertEqual(b.next(now: at(2.1))?.id, "b")
    }

    func testNeedMoreJoinsNextSegmentOnce() throws {
        var b = TalkBoard()
        say(&b, "a", .ja, 0, "今週の納品は")
        _ = b.next(now: t0)
        b.finish(id: "a", reply: .needMore, now: at(1))
        XCTAssertNil(b.next(now: at(1)))
        XCTAssertEqual(row(b, "a")?.state, .waiting)
        b.begin(id: "b", lang: .ja, startMs: 1500, endMs: 2500, now: at(3))
        XCTAssertNil(b.next(now: at(8)), "続きが文字になるのを待つ")
        b.heard(id: "b", text: "できません", now: at(8))
        let j = try XCTUnwrap(b.next(now: at(8)))
        XCTAssertEqual(j.id, "a")
        XCTAssertEqual(j.request.text, "今週の納品はできません")
        XCTAssertEqual(b.rows.count, 1)
        b.finish(id: "a", reply: .needMore, now: at(9))
        XCTAssertEqual(row(b, "a")?.state, .failed, "つなぐのは一度だけ")

        var e = TalkBoard()
        say(&e, "a", .en, 0, "If we")
        _ = e.next(now: t0)
        e.finish(id: "a", reply: .needMore, now: t0)
        say(&e, "b", .en, 1000, "start now.")
        XCTAssertEqual(e.next(now: t0)?.request.text, "If we start now.")
    }

    func testNeedMoreEndsWhenNothingFollows() {
        func waiting() -> TalkBoard {
            var b = TalkBoard()
            say(&b, "a", .ja, 0, "今週の納品は")
            _ = b.next(now: t0)
            b.finish(id: "a", reply: .needMore, now: at(1))
            return b
        }
        var alone = waiting()
        _ = alone.next(now: at(6.9))
        XCTAssertEqual(row(alone, "a")?.state, .waiting)
        _ = alone.next(now: at(7.1))
        XCTAssertEqual(row(alone, "a")?.state, .failed)
        XCTAssertEqual(row(alone, "a")?.text, "今週の納品は", "原文は残す")

        var other = waiting() // 相手が話し始めた
        say(&other, "b", .en, 1000, "OK.", 1)
        XCTAssertEqual(other.next(now: at(1))?.id, "b")
        XCTAssertEqual(row(other, "a")?.state, .failed)

        var far = waiting() // 2 秒より空いた
        say(&far, "b", .ja, 3000, "できません。", 3)
        XCTAssertEqual(far.next(now: at(3))?.request.text, "できません。")
        XCTAssertEqual(row(far, "a")?.state, .failed)
    }

    func testLimitsDoNotRetry() {
        for (status, retry, open) in [(429, 12, 12.0), (503, 0, 5.0)] {
            var b = TalkBoard()
            say(&b, "a", .ja, 0, "一。")
            _ = b.next(now: t0)
            b.finish(id: "a", reply: .failed(status: status, retryAfter: retry), now: t0)
            XCTAssertEqual(row(b, "a")?.state, .failed)
            say(&b, "b", .ja, 1000, "二。", 1)
            XCTAssertNil(b.next(now: at(1)))
            XCTAssertEqual(row(b, "b")?.state, .failed, "待つ間の文は、あとからも送らない")
            XCTAssertEqual([row(b, "a")?.busy, row(b, "b")?.busy], [status == 429, status == 429], "混み合っていると出すのは利用の上限だけ")
            say(&b, "c", .ja, 2000, "三。", open + 0.1)
            XCTAssertEqual(b.next(now: at(open + 0.1))?.id, "c")
        }
        var denied = TalkBoard()
        say(&denied, "a", .ja, 0, "一。")
        _ = denied.next(now: t0)
        denied.finish(id: "a", reply: .failed(status: 401, retryAfter: 0), now: t0)
        say(&denied, "b", .en, 1000, "Two.", 9999)
        XCTAssertNil(denied.next(now: at(9999)))
    }

    func testBacklogLengthAndEmpty() {
        var b = TalkBoard()
        for i in 0..<5 { say(&b, "\(i)", .ja, i * 1000, "\(i)。") }
        XCTAssertEqual(b.next(now: t0)?.id, "2", "溜まったら新しい 3 件だけ")
        XCTAssertEqual(b.rows.map(\.state), [.failed, .failed, .sending, .pending, .pending])
        _ = b.next(now: at(9))
        XCTAssertEqual(row(b, "4")?.state, .failed, "古くなった文は送らない")
        say(&b, "long", .en, 9000, String(repeating: "x", count: 501))
        XCTAssertEqual(row(b, "long")?.state, .failed)
        say(&b, "none", .en, 9500, "  ")
        XCTAssertNil(row(b, "none"))
        b.begin(id: "x", lang: .en, startMs: 9900, endMs: 9990, now: t0)
        b.unheard(id: "x")
        XCTAssertEqual(b.shown.current?.id, "x")
        for i in 0..<20 { say(&b, "m\(i)", .ja, 20_000 + i * 1000, "m") }
        XCTAssertEqual(b.rows.count, TalkBoard.maxRows)
    }

    func testStatusReasons() {
        XCTAssertNil(TalkServer.problem(.obj(["available": .bool(true)])))
        func reason(_ r: String, _ d: String? = nil) -> String { TalkServer.problem(.obj(["available": .bool(false), "reason": .str(r), "detail": .from(d)])) ?? "" }
        XCTAssertTrue(reason("anthropic_not_configured").contains("設定されていません"))
        XCTAssertTrue(reason("anthropic_not_configured", "authentication_failed").contains("使えません"))
        XCTAssertTrue(reason("disabled").contains("停止しています"))
        XCTAssertTrue(reason("rate_limited").contains("混み合って"))
        XCTAssertTrue(reason("connection_failed").contains("つながりません"))
        for s in [403, 404] { XCTAssertTrue(TalkServer.problem(APIError(status: s, code: "", message: "")).contains("サーバーを更新してください")) }
        XCTAssertTrue(TalkServer.problem(.offline).contains("つながりません"))
    }
}

/// 送る・閉じる・裏に回る。通信は差し替える
@MainActor
final class TalkSessionTests: XCTestCase {
    /// 返事を手で返す通信
    actor Wire {
        private(set) var requests: [TalkRequest] = []
        private var waiting: [CheckedContinuation<TalkReply, Never>] = []
        func send(_ r: TalkRequest) async -> TalkReply {
            requests.append(r)
            return await withCheckedContinuation { waiting.append($0) }
        }
        func answer(_ r: TalkReply) { waiting.removeFirst().resume(returning: r) }
    }

    private func wait(_ what: String, _ f: () async -> Bool) async throws {
        for _ in 0..<200 {
            if await f() { return }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTFail(what)
    }
    private func say(_ s: TalkSession, _ id: String, _ lang: TalkLang, _ ms: Int, _ text: String) {
        s.begin(id: id, lang: lang, startMs: ms, endMs: ms + 500)
        s.heard(id: id, text: text)
    }

    func testTranslatesThenSwitchesLanguage() async throws {
        let w = Wire()
        let s = TalkSession { await w.send($0) }
        XCTAssertEqual(s.lang, .ja)
        XCTAssertEqual(s.tag.language, "ja-JP")
        say(s, "a", .ja, 0, "始めます。")
        try await wait("送る") { await w.requests.count == 1 }
        s.choose(.en)
        XCTAssertEqual(s.tag.language, "en-US")
        XCTAssertTrue(s.accepts(s.tag.epoch), "切り替えても、押す前の区間を捨てない")
        await w.answer(.ok("Let's start."))
        try await wait("訳") { s.board.shown.current?.translated == "Let's start." }
        s.close()
    }

    func testRepliesAfterCloseAreDropped() async throws {
        let w = Wire()
        let s = TalkSession { await w.send($0) }
        let epoch = s.tag.epoch
        say(s, "a", .ja, 0, "始めます。")
        try await wait("送る") { await w.requests.count == 1 }
        s.close()
        await w.answer(.ok("late"))
        say(s, "b", .ja, 1000, "閉じた後。")
        try await Task.sleep(nanoseconds: 700_000_000)
        XCTAssertTrue(s.board.rows.isEmpty)
        XCTAssertFalse(s.accepts(epoch))
        let n = await w.requests.count
        XCTAssertEqual(n, 1)
    }

    func testBackgroundSendsNothingAndResumesWithNewSpeech() async throws {
        let w = Wire()
        let s = TalkSession { await w.send($0) }
        let before = s.tag.epoch
        say(s, "a", .ja, 0, "一。")
        say(s, "b", .ja, 1000, "二。")
        try await wait("送る") { await w.requests.count == 1 }
        s.pause()
        XCTAssertNil(s.tag.epoch)
        XCTAssertFalse(s.accepts(before))
        await w.answer(.ok("One."))
        try await wait("送ってあった訳は入る") { s.board.rows.first?.translated == "One." }
        let n = await w.requests.count
        XCTAssertEqual(n, 1)
        s.resume()
        XCTAssertFalse(s.accepts(before), "戻る前に始まった発言は訳さない")
        XCTAssertTrue(s.accepts(s.tag.epoch))
        XCTAssertFalse(s.accepts(nil), "翻訳の外の区間は訳さない")
        say(s, "c", .ja, 2000, "三。")
        try await wait("戻った後の発言") { await w.requests.last?.text == "三。" }
        await w.answer(.failed(status: 0, retryAfter: 0))
        try await wait("失敗") { s.board.rows.last?.state == .failed }
        try await Task.sleep(nanoseconds: 700_000_000)
        let m = await w.requests.count
        XCTAssertEqual(m, 2, "失敗しても送り直さない")
        s.close()
    }
}

/// 録音の区切り：言語は区間ごと。時刻は止めない
final class SegmentCutterTests: XCTestCase {
    private func tone(_ ms: Int, _ amp: Double = 0.3) -> [Int16] {
        (0..<(vadSampleRate * ms / 1000)).map { Int16(amp * 32767 * sin(Double($0) * 2 * .pi * 220 / Double(vadSampleRate))) }
    }
    private func segments(_ e: [SegmentCutter.Event]) -> [Recorder.Segment] {
        e.compactMap { if case .segment(let s) = $0 { return s } else { return nil } }
    }

    func testPressingTheButtonClosesTheSegmentInTheOldLanguage() {
        var c = SegmentCutter()
        XCTAssertTrue(segments(c.push(tone(1000))).isEmpty)
        let normal = segments(c.change(to: TalkTag(language: "ja-JP", epoch: 1)))
        XCTAssertEqual(normal.count, 1)
        XCTAssertNil(normal[0].language)
        XCTAssertNil(normal[0].talkEpoch, "始める前からの区間は訳さない")

        _ = c.push(tone(1005))
        let ja = segments(c.change(to: TalkTag(language: "en-US", epoch: 1)))
        XCTAssertEqual(ja.map(\.language), ["ja-JP"])
        XCTAssertEqual(ja.map(\.talkEpoch), [1])
        _ = c.push(tone(1005))
        let en = segments(c.change(to: nil))
        XCTAssertEqual(en.map(\.language), ["en-US"])
        XCTAssertGreaterThanOrEqual(en[0].startMs, ja[0].endMs, "前の音を次の区間に入れない")
        // 端数を捨てないので、切り替えても録音の時刻がずれない（1000 + 1005 + 1005）
        XCTAssertEqual(c.positionMs, 3000, accuracy: 30)

        _ = c.push(tone(1000))
        let after = segments(c.flush())
        XCTAssertEqual(after.count, 1)
        XCTAssertNil(after[0].language)
        XCTAssertNil(after[0].talkEpoch)
    }

    func testManySwitchesDoNotShiftTime() {
        var c = SegmentCutter()
        for i in 0..<200 {
            _ = c.push(tone(100, 0))
            _ = c.change(to: TalkTag(language: i % 2 == 0 ? "ja-JP" : "en-US", epoch: 1))
        }
        XCTAssertEqual(c.positionMs, 20_000, accuracy: 30)
    }

    func testOldSoundIsNotPaddedIntoTheNextLanguage() {
        var c = SegmentCutter()
        _ = c.push(tone(60)) // まだ声と決まっていない
        _ = c.change(to: TalkTag(language: "en-US", epoch: 1))
        _ = c.push(tone(600))
        let s = segments(c.flush())
        XCTAssertEqual(s.count, 1)
        XCTAssertGreaterThanOrEqual(s[0].startMs, 60)
    }

    func testShortCutsOnlyWhileTalking() {
        func lengths(_ tag: TalkTag?) -> [Int] {
            var c = SegmentCutter()
            _ = c.change(to: TalkTag(language: "ja-JP", epoch: 1))
            _ = c.change(to: tag)
            let evs = c.push(tone(14_000)) + c.push(tone(480, 0)) + c.push(tone(1000)) + c.flush()
            return segments(evs).map { $0.endMs - $0.startMs }
        }
        let talk = lengths(TalkTag(language: "ja-JP", epoch: 1))
        XCTAssertEqual(talk.count, 5, "\(talk)")
        XCTAssertTrue(talk.allSatisfy { $0 <= 4530 }, "\(talk)")
        let normal = lengths(nil)
        XCTAssertTrue(normal.contains { $0 > 13_000 }, "終えたら元の長さ：\(normal)")
    }
}
