import XCTest

/// 17.85・17.88・17.90・17.91：文字起こしの取り込み → AI でメモ → 宿題の編集 → 画像を消す。
/// 手元のサーバー（mock）と ios/seed-mock.mjs の会議を相手に操作する。渡さなければ飛ばす
final class DigestFlowTests: XCTestCase {
    private func shot(_ app: XCUIApplication, _ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
        if let dir = ProcessInfo.processInfo.environment["MYREC_SHOTS"] {
            try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }

    private func launch() throws -> XCUIApplication {
        let env = ProcessInfo.processInfo.environment
        guard env["MYREC_SERVER"] != nil else { throw XCTSkip("MYREC_SERVER がありません") }
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(ja)"]
        for k in ["MYREC_SERVER", "MYREC_PASSWORD"] { app.launchEnvironment[k] = env[k] }
        app.launchEnvironment["MYREC_TAB"] = "home"
        app.launch()
        XCTAssertTrue(app.navigationBars["会議"].waitForExistence(timeout: 20))
        return app
    }

    /// 見えるまで下へ送る
    private func reveal(_ app: XCUIApplication, _ e: XCUIElement) {
        for _ in 0..<8 where !(e.exists && e.isHittable) { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(e.exists && e.isHittable, "\(e) が見つからない")
    }

    func testImportMemoAndTodos() throws {
        let app = try launch()
        app.buttons["録音・文字起こしを取り込む"].tap()
        let box = app.textViews["文字起こしを貼り付ける"]
        XCTAssertTrue(box.waitForExistence(timeout: 5))
        box.tap()
        box.typeText("[14:02:10] 自分：始めます。\n[14:03:00] 山田：見積もりを金曜までに送ります。\n[14:05:00] 自分：お願いします。")
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS '発言 3件'")).firstMatch.waitForExistence(timeout: 5))
        let name = "取り込み \(Int(Date().timeIntervalSince1970) % 100_000)"
        let title = app.textFields["会議名"]
        title.tap()
        title.typeText(name)
        shot(app, "d1-import")
        app.navigationBars.buttons["取り込む"].tap()

        // 取り込んだら、その会議が開く
        let memo = app.buttons["メモを書く・AI に書かせる"]
        XCTAssertTrue(app.navigationBars.element.waitForExistence(timeout: 5))
        reveal(app, memo)
        memo.tap()
        let recipe = app.buttons["決まったこと・やること"]
        XCTAssertTrue(recipe.waitForExistence(timeout: 5))
        recipe.tap()
        XCTAssertTrue(app.staticTexts["メモの末尾に足しました"].waitForExistence(timeout: 20))
        XCTAssertFalse((app.textViews["メモ"].value as? String ?? "").isEmpty)
        shot(app, "d2-memo")
        app.navigationBars.buttons["閉じる"].tap()
        XCTAssertTrue(app.buttons["メモを直す・AI で足す"].waitForExistence(timeout: 5))

        // 宿題：足す → 済みにする → 担当を入れる
        let add = app.textFields["やることを足す"]
        for _ in 0..<4 where !add.isHittable { app.swipeDown(velocity: .slow) }
        add.tap()
        add.typeText("見積もりを送る\n")
        let check = app.buttons["「見積もりを送る」を済みにする"]
        XCTAssertTrue(check.waitForExistence(timeout: 5))
        check.tap()
        XCTAssertTrue(app.buttons["「見積もりを送る」を終わっていないに戻す"].waitForExistence(timeout: 5))
        app.buttons["見積もりを送る"].firstMatch.tap()
        let owner = app.textFields["担当"]
        XCTAssertTrue(owner.waitForExistence(timeout: 5))
        owner.tap()
        owner.typeText("山田")
        app.navigationBars.buttons["保存"].tap()
        XCTAssertTrue(app.buttons.containing(NSPredicate(format: "label CONTAINS '山田'")).firstMatch.waitForExistence(timeout: 5))
        shot(app, "d3-todos")
    }

    func testDeleteCapture() throws {
        let app = try launch()
        let meeting = app.staticTexts["画像のある会議"]
        XCTAssertTrue(meeting.waitForExistence(timeout: 15))
        meeting.tap()
        let thumb = app.buttons["00:05 の画像"]
        XCTAssertTrue(thumb.waitForExistence(timeout: 15))
        reveal(app, thumb)
        shot(app, "d4-captures")
        thumb.tap()
        let trash = app.buttons["画像を消す"]
        XCTAssertTrue(trash.waitForExistence(timeout: 10))
        trash.tap()
        app.buttons["消す"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["キャプチャ 1枚"].waitForExistence(timeout: 10))
        XCTAssertFalse(thumb.exists)
    }
}
