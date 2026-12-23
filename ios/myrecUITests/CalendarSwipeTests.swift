import XCTest

/// 17.48 カレンダーの 1 日の時間割を左右に払うと、指に付いて動き、前の日・次の日へ移る
final class CalendarSwipeTests: XCTestCase {
    func testSwipeMovesDay() throws {
        let app = launch()
        let title = app.navigationBars.firstMatch.staticTexts.firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        let start = title.label
        let lunch = app.staticTexts["昼食"].firstMatch
        XCTAssertTrue(lunch.waitForExistence(timeout: 10))

        // 予定の上から払っても、予定は開かずに日が変わる
        drag(app, from: 0.85, to: 0.15, y: 0.42)
        XCTAssertTrue(wait { title.label != start }, "左に払うと次の日へ（\(title.label)）")
        let next = title.label

        drag(app, from: 0.15, to: 0.85, y: 0.5)
        XCTAssertTrue(wait { title.label == start }, "右に払うと元の日へ（\(title.label)）")

        // 縦に動かしても日は変わらない
        app.swipeUp()
        sleep(1)
        XCTAssertEqual(title.label, start)

        // 縦に動かしたあとも、横に払える
        drag(app, from: 0.85, to: 0.15, y: 0.5)
        XCTAssertTrue(wait { title.label == next })
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.lifetime = .keepAlways
        add(shot)
    }

    /// 17.78 URL のない予定の詳細にも「共有用にコピー」があり、押すと「コピーしました」に変わる
    func testCopyShareText() throws {
        let app = launch()
        let lunch = app.staticTexts["昼食"].firstMatch
        XCTAssertTrue(lunch.waitForExistence(timeout: 10))
        lunch.tap()
        let copy = app.buttons["共有用にコピー"]
        XCTAssertTrue(copy.waitForExistence(timeout: 5))
        copy.tap()
        // 2 秒で戻るので、すぐに見始める（waitForExistence は 1 秒後から）
        XCTAssertTrue(wait { app.buttons["コピーしました"].exists })
    }

    /// 模擬の予定でカレンダーを開く。ログインしていなければ、渡されたサーバーに入る
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        for k in ["MYREC_SERVER", "MYREC_PASSWORD"] { app.launchEnvironment[k] = ProcessInfo.processInfo.environment[k] }
        app.launchEnvironment["MYREC_DEMO_CALENDAR"] = "1"
        app.launchEnvironment["MYREC_TAB"] = "calendar"
        app.launch()
        return app
    }

    private func drag(_ app: XCUIApplication, from: CGFloat, to: CGFloat, y: CGFloat) {
        let a = app.coordinate(withNormalizedOffset: CGVector(dx: from, dy: y))
        let b = app.coordinate(withNormalizedOffset: CGVector(dx: to, dy: y))
        a.press(forDuration: 0.05, thenDragTo: b, withVelocity: .fast, thenHoldForDuration: 0)
    }

    private func wait(_ f: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(5)
        while Date() < end {
            if f() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        return f()
    }
}
