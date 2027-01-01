import XCTest

/// 17.104 対面の同時翻訳。MYREC_DEMO_TRANSLATE の見本の発言と訳で、録音中の画面から入って戻るまで（Claude は呼ばない）
final class TalkFlowTests: XCTestCase {
    private let ja = "来月から始められますか。", jaInEn = "Can we start next month?"
    private let en = "Yes, the first Monday works for us.", enInJa = "はい、最初の月曜日で大丈夫です。"
    private var app: XCUIApplication!

    override func tearDown() {
        XCUIDevice.shared.appearance = .light
    }

    func testTalkFlow() throws {
        try record("1")
        shot("talk-1-live")
        app.buttons["同時翻訳"].tap()
        expect("talk-ja-current", ja)
        expect("talk-en-current", jaInEn)
        XCTAssertTrue(app.buttons["日本語を聞き取り中"].isSelected)
        if ProcessInfo.processInfo.environment["MYREC_FRESH"] == "1" { XCTAssertTrue(app.buttons["反転"].isSelected, "はじめは反転") }
        turn("反転")
        checkLayout(flipped: true)
        shot("talk-2-ja-flipped")
        turn("通常")
        checkLayout(flipped: false)
        expect("talk-ja-current", ja)
        expect("talk-en-current", jaInEn)
        shot("talk-3-ja-normal")

        // 相手（回した側）のボタンも、見えている所で押せる
        turn("反転")
        app.buttons["Tap to speak English"].tap()
        XCTAssertTrue(app.buttons["Listening in English"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["押して日本語で話す"].exists)
        expect("talk-en-current", en)
        expect("talk-ja-current", enInJa)
        expect("talk-ja-previous", ja)
        shot("talk-4-en-flipped")
        turn("通常")
        expect("talk-en-current", en)
        shot("talk-5-en-normal")

        // 戻っても録音は続き、開き直しても向きを覚えている。言語は日本語から
        app.buttons["録音画面に戻る"].tap()
        XCTAssertTrue(app.buttons["録音を終える"].waitForExistence(timeout: 5))
        app.buttons["同時翻訳"].tap()
        XCTAssertTrue(app.buttons["日本語を聞き取り中"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["通常"].isSelected)
        turn("反転")
        app.buttons["録音画面に戻る"].tap()
        finish()
    }

    func testBusyAsksToWait() throws {
        try record("busy")
        app.buttons["同時翻訳"].tap()
        expect("talk-ja-note", "混み合っています。少し待ってください。")
        expect("talk-en-note", "Translation is busy. Please wait a moment.")
        expect("talk-ja-current", ja)
        turn("反転")
        shot("talk-11-busy")
        app.buttons["録音画面に戻る"].tap()
        finish()
    }

    func testFailureKeepsOriginal() throws {
        try record("fail")
        app.buttons["同時翻訳"].tap()
        expect("talk-ja-note", "翻訳できませんでした。もう一度話してください。")
        expect("talk-en-note", "Translation unavailable. Please say it again.")
        expect("talk-ja-current", ja)
        turn("反転")
        shot("talk-6-failed")
        app.buttons["録音画面に戻る"].tap()
        finish()
    }

    func testDark() throws {
        try record("1")
        XCUIDevice.shared.appearance = .dark
        app.buttons["同時翻訳"].tap()
        expect("talk-en-current", jaInEn)
        turn("反転")
        Thread.sleep(forTimeInterval: 1)
        XCTAssertLessThan(try brightness(), 90, "暗い画面になっている")
        shot("talk-7-dark")
        app.buttons["録音画面に戻る"].tap()
        finish()
    }

    func testLargeTextAndLongSentences() throws {
        try record("long", size: "UICTContentSizeCategoryAccessibilityXL")
        XCTAssertTrue(app.buttons["同時翻訳"].isHittable && app.buttons["メモ"].isHittable && app.buttons["印をつける"].isHittable)
        shot("talk-8-live-large")
        app.buttons["同時翻訳"].tap()
        XCTAssertTrue(app.staticTexts["talk-en-current"].waitForExistence(timeout: 8))
        turn("反転")
        XCTAssertTrue(app.buttons["Tap to speak English"].isHittable && app.buttons["日本語を聞き取り中"].isHittable && app.buttons["録音画面に戻る"].isHittable)
        shot("talk-9-large-long")
        app.buttons["録音画面に戻る"].tap()
        finish()
    }

    func testLongSentencesAtNormalSize() throws {
        try record("long")
        app.buttons["同時翻訳"].tap()
        XCTAssertTrue(app.staticTexts["talk-en-current"].waitForExistence(timeout: 8))
        app.buttons["Tap to speak English"].tap()
        XCTAssertTrue(app.staticTexts["talk-ja-previous"].waitForExistence(timeout: 8))
        turn("反転")
        shot("talk-10-long")
        app.buttons["録音画面に戻る"].tap()
        finish()
    }

    // ----------------------------------------------------------------

    /// 録音中の画面まで進む
    private func record(_ mode: String, size: String? = nil) throws {
        let env = ProcessInfo.processInfo.environment
        guard env["MYREC_SERVER"] != nil else { throw XCTSkip("MYREC_SERVER がありません") }
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(ja)"] + (size.map { ["-UIPreferredContentSizeCategoryName", $0] } ?? [])
        for k in ["MYREC_SERVER", "MYREC_PASSWORD"] { app.launchEnvironment[k] = env[k] }
        app.launchEnvironment["MYREC_TAB"] = "home"
        app.launchEnvironment["MYREC_DEMO_TRANSLATE"] = mode
        app.launch()
        let start = app.buttons["録音を始める"]
        XCTAssertTrue(start.waitForExistence(timeout: 20))
        start.tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let stop = app.buttons["録音を終える"]
        for _ in 0..<4 where !stop.waitForExistence(timeout: 2) {
            for label in ["許可", "OK", "Allow"] where springboard.alerts.buttons[label].exists {
                springboard.alerts.buttons[label].tap()
                break
            }
        }
        XCTAssertTrue(stop.waitForExistence(timeout: 10), "録音中の画面が出る")
    }

    private func finish() {
        XCTAssertTrue(app.buttons["録音を終える"].waitForExistence(timeout: 5), "録音は続いている")
        app.buttons["録音を終える"].tap()
        XCTAssertTrue(app.buttons["録音を始める"].waitForExistence(timeout: 60))
    }

    private func turn(_ label: String) {
        let b = app.buttons[label]
        XCTAssertTrue(b.waitForExistence(timeout: 5))
        if !b.isSelected { b.tap() }
        XCTAssertTrue(b.wait(for: \.isSelected, toEqual: true, timeout: 5))
    }

    private func expect(_ id: String, _ text: String) {
        let e = app.staticTexts[id]
        XCTAssertTrue(e.waitForExistence(timeout: 8), id)
        XCTAssertTrue(e.wait(for: \.label, toEqual: text, timeout: 8), "\(id)：\(e.label)")
    }

    /// 上半分が英語、下半分が日本語。反転では英語のボタンが画面の上の端、通常では文の下に来る
    private func checkLayout(flipped: Bool) {
        let top = app.staticTexts["talk-en-current"].frame, topButton = app.buttons["talk-en-button"].frame
        let bottom = app.staticTexts["talk-ja-current"].frame, bottomButton = app.buttons["talk-ja-button"].frame
        let strip = app.buttons["録音画面に戻る"].frame
        XCTAssertEqual(topButton.midY < top.midY, flipped)
        XCTAssertLessThan(max(top.maxY, topButton.maxY), strip.midY)
        XCTAssertGreaterThan(min(bottom.minY, bottomButton.minY), strip.midY)
        XCTAssertGreaterThan(bottomButton.minY, bottom.maxY)
        for f in [top, topButton, strip, bottom, bottomButton] { XCTAssertTrue(app.frame.contains(f), "\(f)") }
    }

    /// 画面全体の平均の明るさ（0〜255）
    private func brightness() throws -> Int {
        let image = try XCTUnwrap(app.screenshot().image.cgImage)
        var pixel: [UInt8] = [0]
        let c = try XCTUnwrap(CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 1, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0))
        c.interpolationQuality = .medium
        c.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return Int(pixel[0])
    }

    private func shot(_ name: String) {
        // 切り替えの動きが止まってから撮る
        Thread.sleep(forTimeInterval: 0.6)
        let s = app.screenshot()
        let a = XCTAttachment(screenshot: s)
        a.name = name
        a.lifetime = .keepAlways
        add(a)
        if let dir = ProcessInfo.processInfo.environment["MYREC_SHOTS"] {
            try? s.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
