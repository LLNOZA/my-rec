import XCTest

/// 17.49 カレンダーの読み込みの順番
/// - 今の週を読んだあと、前後の週も裏で読んでおく。次の週へ移っても「読み込んでいます…」が出ない
/// - 読んだ予定は端末に置く。次に開いたときは、読み終わるのを待たずに前回の予定が出る
/// - はじめに開くのはカレンダー
final class CalendarPrefetchTests: XCTestCase {
    func testPrefetchAndCache() throws {
        let app = XCUIApplication()
        for k in ["MYREC_SERVER", "MYREC_PASSWORD"] { app.launchEnvironment[k] = ProcessInfo.processInfo.environment[k] }  // ログインしていなければ入る
        app.launchEnvironment["MYREC_DEMO_CALENDAR"] = "1"
        app.launchEnvironment["MYREC_DEMO_DELAY_MS"] = "6000"  // 1 週読むのに 6 秒かかることにする
        app.launchEnvironment["MYREC_CLEAR_CACHE"] = "1"
        app.launch()  // MYREC_TAB なし：はじめからカレンダーが開く
        let loading = app.staticTexts["読み込んでいます…"].firstMatch
        let lunch = event(app, "昼食")
        // 対照：端末に何もないときは、読み終わるまで「読み込んでいます…」
        XCTAssertTrue(loading.waitForExistence(timeout: 30), "はじめにカレンダーが開き、読んでいる間はそう出る")
        XCTAssertTrue(lunch.waitForExistence(timeout: 15))
        sleep(9)  // 前後の週を読み終わるのを待つ

        app.buttons["次の週"].tap()
        let s1 = XCTAttachment(screenshot: app.screenshot()); s1.name = "next-week"; s1.lifetime = .keepAlways; add(s1)
        XCTAssertTrue(event(app, "朝会").waitForExistence(timeout: 1), "先に読んだ次の週は、すぐ予定が出る")
        XCTAssertFalse(loading.exists)
        sleep(4)  // 端末に書き終わるのを待つ

        // 開き直す：前回の予定がすぐ出る（読み直しは裏で 6 秒かかる）
        app.terminate()
        app.launchEnvironment["MYREC_CLEAR_CACHE"] = "0"
        app.launch()
        XCTAssertTrue(lunch.waitForExistence(timeout: 5), "端末に置いた予定がすぐ出る")
        XCTAssertFalse(loading.exists)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.lifetime = .keepAlways
        add(shot)
    }

    /// 予定は「題 時刻」をまとめたボタンになっている
    private func event(_ app: XCUIApplication, _ title: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title + " ")).firstMatch
    }
}
