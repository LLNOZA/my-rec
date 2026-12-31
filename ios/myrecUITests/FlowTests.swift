import XCTest

/// 手元のサーバー（mock モード）を相手に、ログインから録音までを通しで操作する。
/// 実行のしかたは ios/README.md（TEST_RUNNER_MYREC_SERVER などを渡す）。渡さなければ飛ばす
final class FlowTests: XCTestCase {
    private func shot(_ app: XCUIApplication, _ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
        if let dir = ProcessInfo.processInfo.environment["MYREC_SHOTS"] {
            try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }

    func testLoginListDetailBotAndRecording() throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["MYREC_SERVER"], let password = env["MYREC_PASSWORD"] else { throw XCTSkip("MYREC_SERVER がありません") }
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(ja)"]
        app.launchEnvironment["MYREC_TAB"] = "home"  // 17.49 はじめはカレンダーなので、会議の一覧から始める
        app.launch()

        // ログイン（前の回のログインが残っていれば飛ばす）
        if app.buttons["ログイン"].waitForExistence(timeout: 5) {
            shot(app, "1-login")
            // 既定のサーバーを入れていないビルドでは、はじめから URL の欄が出ている
            if app.buttons["サーバーを変える"].exists { app.buttons["サーバーを変える"].tap() }
            let url = app.textFields["サーバーの URL"]
            url.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
            url.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 80) + server)
            app.secureTextFields["パスワード"].tap()
            app.secureTextFields["パスワード"].typeText(password + "\n")
            if app.buttons["ログイン"].exists, app.buttons["ログイン"].isHittable { app.buttons["ログイン"].tap() }
        }
        XCTAssertTrue(app.navigationBars["会議"].waitForExistence(timeout: 15))
        let seeded = app.staticTexts["週次の定例（Mac で録った会議）"]
        XCTAssertTrue(seeded.waitForExistence(timeout: 15), "同期した会議が一覧に出る")
        shot(app, "2-home")

        // 縦はまとめ・メモから開始し、字幕に切り替える。
        seeded.tap()
        let tabs = app.segmentedControls.buttons
        let notes = tabs["まとめ・メモ"]
        let captions = tabs["字幕"]
        let split = tabs["横並び"]
        let title = app.staticTexts["meeting-detail-title"]
        let line = app.buttons["meeting-caption-seed-weekly-u1"]
        XCTAssertTrue(notes.waitForExistence(timeout: 5))
        XCTAssertTrue(notes.isSelected)
        XCTAssertFalse(split.exists)
        XCTAssertTrue(app.buttons["要約を作る"].waitForExistence(timeout: 5))
        XCTAssertFalse(line.exists && line.isHittable)
        captions.tap()
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertTrue(line.isHittable)
        XCTAssertFalse(title.exists && title.isHittable)
        shot(app, "3-detail")

        // 横向きの初期表示は先頭の「横並び」。左右が同時に操作できる。
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(split.waitForExistence(timeout: 5))
        XCTAssertTrue(split.isSelected)
        XCTAssertLessThan(split.frame.midX, notes.frame.midX)
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertTrue(title.isHittable && line.isHittable)
        XCTAssertLessThan(title.frame.midX, app.frame.midX)
        XCTAssertGreaterThan(line.frame.midX, app.frame.midX)
        shot(app, "3a-side-by-side")

        // 字幕を直している間に縦へ戻しても、下書きと縦で選んだタブを保つ。
        line.tap()
        let editor = app.textViews.firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.typeText("（直した）")
        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue((editor.value as? String ?? "").contains("（直した）"))
        app.buttons["保存"].tap()
        XCTAssertTrue(captions.waitForExistence(timeout: 5))
        XCTAssertTrue(captions.isSelected)
        XCTAssertTrue(line.label.contains("手直し済み") && line.label.contains("（直した）"))
        // 要約（サーバーは OPENAI_MOCK=1 で動かしておく）
        notes.tap()
        XCTAssertTrue(app.buttons["要約を作る"].waitForExistence(timeout: 5))
        app.buttons["要約を作る"].tap()
        XCTAssertTrue(app.staticTexts["決まったこと"].waitForExistence(timeout: 15), "要約が出る")
        XCTAssertTrue(app.buttons["要約を作り直す"].exists)
        shot(app, "3b-summary")
        app.navigationBars.buttons.firstMatch.tap()

        // 録音ボット
        app.buttons["ボットを呼ぶ"].tap()
        let field = app.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("https://meet.google.com/abc-defg-hij")
        app.buttons["呼ぶ"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH '録音ボット：'")).firstMatch.waitForExistence(timeout: 10))
        // mock のボットは時間で進む：録音中になるのを待つ
        XCTAssertTrue(app.staticTexts["録音ボット：録音中"].waitForExistence(timeout: 40))
        shot(app, "4-bot")
        app.buttons["退出させる"].tap()
        XCTAssertTrue(app.staticTexts["録音ボット：録音済み"].waitForExistence(timeout: 60))
        shot(app, "5-bot-done")
        app.navigationBars.buttons.firstMatch.tap()

        // 録音（マイクと音声認識の許可は simctl privacy で先に出しておく）
        app.buttons["録音を始める"].tap()
        // マイクと音声認識の許可（初回だけ出る）
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for _ in 0..<3 {
            let alert = springboard.alerts.firstMatch
            guard alert.waitForExistence(timeout: 4) else { break }
            for label in ["許可", "OK", "Allow"] where alert.buttons[label].exists {
                alert.buttons[label].tap()
                break
            }
        }
        let stop = app.buttons["録音を終える"]
        XCTAssertTrue(stop.waitForExistence(timeout: 15), "録音中の画面が出る")
        sleep(3)
        app.buttons["印をつける"].tap()
        XCTAssertTrue(app.buttons["印をつける（1）"].waitForExistence(timeout: 5))
        shot(app, "6-live")
        stop.tap()
        XCTAssertTrue(app.navigationBars["会議"].waitForExistence(timeout: 100))
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH '録音 '")).firstMatch.waitForExistence(timeout: 10))
        shot(app, "7-home-after")

        // 設定
        app.buttons["設定"].tap()
        XCTAssertTrue(app.staticTexts["文字起こし"].waitForExistence(timeout: 5) || app.staticTexts["エンジン"].waitForExistence(timeout: 2))
        shot(app, "8-settings")
    }
}
