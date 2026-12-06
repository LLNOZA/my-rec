import XCTest

/// 新しい画面（AI に聞く・カレンダー・会議の詳細の議事メモと AI に聞く）を、手元のサーバー（mock）を相手に通しで操作する。
/// 一覧に「ABC商事 山田様｜新サービスのご提案」（議事メモつき）があることが前提。渡さなければ飛ばす
final class FeatureFlowTests: XCTestCase {
    private func shot(_ app: XCUIApplication, _ name: String) {
        if let dir = ProcessInfo.processInfo.environment["MYREC_SHOTS"] {
            try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }

    func testAskAllCalendarAndDetailExtras() throws {
        let env = ProcessInfo.processInfo.environment
        guard env["MYREC_SERVER"] != nil else { throw XCTSkip("MYREC_SERVER がありません") }
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(ja)"]
        app.launchEnvironment["MYREC_SERVER"] = env["MYREC_SERVER"]
        app.launchEnvironment["MYREC_PASSWORD"] = env["MYREC_PASSWORD"]
        app.launchEnvironment["MYREC_TAB"] = "home"  // 17.49 はじめはカレンダーなので、会議の一覧から始める
        app.launch()
        let meeting = app.staticTexts["ABC商事 山田様｜新サービスのご提案"]
        XCTAssertTrue(meeting.waitForExistence(timeout: 20), "一覧に会議が出る")
        XCTAssertTrue(app.staticTexts["在庫管理の導入を相談した。見積もりを来週送る。"].exists, "一覧に要約の頭が出る")

        // 会議の詳細：議事メモ・前提と議題・AI に聞く
        meeting.tap()
        XCTAssertTrue(app.staticTexts["議事メモ"].waitForExistence(timeout: 5) || app.otherElements["議事メモ"].exists)
        app.swipeUp()
        shot(app, "f1-detail")
        let field = app.textFields["この会議について質問"]
        if field.waitForExistence(timeout: 5) {
            field.tap()
            field.typeText("決まったことは？")
            app.buttons["聞く"].firstMatch.tap()
            XCTAssertTrue(app.staticTexts["決まったことは？"].waitForExistence(timeout: 20), "質問が残る")
            shot(app, "f2-ask")
        }
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // AI に聞く（すべての会議）
        app.tabBars.buttons["AI に聞く"].tap()
        XCTAssertTrue(app.navigationBars["AI に聞く"].waitForExistence(timeout: 5))
        app.buttons["先週の会議で決まったことは？"].tap()
        XCTAssertTrue(app.staticTexts["先週の会議で決まったことは？"].waitForExistence(timeout: 30))
        sleep(3)
        shot(app, "f3-askall")

        // カレンダー（このサーバーには Google の設定がない）
        app.tabBars.buttons["カレンダー"].tap()
        // 17.39 題は日付（今日 12月4日（金）など）。左上の「今日」で開いたことを見る
        XCTAssertTrue(app.navigationBars.buttons["今日"].waitForExistence(timeout: 5))
        sleep(2)
        shot(app, "f4-calendar")
    }
}
