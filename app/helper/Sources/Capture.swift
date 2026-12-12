// 画面のキャプチャ（CONTRACTS.md 17.8）：会議のウィンドウ（Zoom・Teams・ブラウザ・Keynote など）や画面全体を、押した瞬間の画像にする。
// ScreenCaptureKit を使う。初回は macOS の「画面収録」の許可が要る（許可がなければ kind=permission で返す）。
import Foundation
import AppKit
import ScreenCaptureKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

enum CaptureTargets {
    /// 撮れる対象の一覧：見えているウィンドウ（小さすぎるもの・myrec 自身・メニューバーなどは除く）と画面
    static func list() async throws -> [String: Any] {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        } catch {
            throw HelperError(kind: "permission", message: "画面収録が許可されていません（\(error.localizedDescription)）")
        }
        let me = ProcessInfo.processInfo.processIdentifier
        let skip: Set<String> = ["com.apple.dock", "com.apple.WindowManager", "com.apple.controlcenter", "com.apple.notificationcenterui", "jp.myrec.app", "jp.myrec.helper", "com.apple.Spotlight"]
        var windows: [[String: Any]] = []
        for w in content.windows {
            guard let app = w.owningApplication, app.processID != me, !skip.contains(app.bundleIdentifier) else { continue }
            guard w.isOnScreen, w.windowLayer == 0, w.frame.width >= 240, w.frame.height >= 160 else { continue }
            windows.append([
                "kind": "window",
                "id": Int(w.windowID),
                "app": app.applicationName,
                "bundleId": app.bundleIdentifier,
                "title": w.title ?? "",
                "width": Int(w.frame.width),
                "height": Int(w.frame.height),
                "onScreen": w.isOnScreen,
            ])
        }
        // 前に出ているもの・大きいものから
        windows.sort { a, b in
            let ao = a["onScreen"] as? Bool ?? false, bo = b["onScreen"] as? Bool ?? false
            if ao != bo { return ao }
            return (a["width"] as? Int ?? 0) * (a["height"] as? Int ?? 0) > (b["width"] as? Int ?? 0) * (b["height"] as? Int ?? 0)
        }
        let displays: [[String: Any]] = content.displays.enumerated().map { i, d in
            ["kind": "display", "id": Int(d.displayID), "app": "画面全体", "title": content.displays.count > 1 ? "画面 \(i + 1)" : "画面全体", "width": d.width, "height": d.height, "onScreen": true]
        }
        return ["targets": windows + displays]
    }

    /// 対象を撮って JPEG で path に書く。長い辺は maxSide まで縮める
    static func still(kind: String, id: Int, path: String, maxSide: Int) async throws -> [String: Any] {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        } catch {
            throw HelperError(kind: "permission", message: "画面収録が許可されていません（\(error.localizedDescription)）")
        }
        var w = 0, h = 0
        let display = kind == "display" ? content.displays.first(where: { Int($0.displayID) == id }) : nil
        let window = kind == "display" ? nil : content.windows.first(where: { Int($0.windowID) == id })
        if kind == "display" {
            guard let d = display else { throw HelperError(kind: "gone", message: "その画面が見つかりません") }
            w = d.width; h = d.height
        } else {
            guard let win = window, win.isOnScreen else { throw HelperError(kind: "gone", message: "そのウィンドウが閉じられました。撮る対象を選び直してください") }
            w = Int(win.frame.width); h = Int(win.frame.height)
        }
        // 撮る条件（フィルター）はメインスレッドで作る（ウィンドウサーバーとのやり取りがあるため）
        let filter: SCContentFilter = await MainActor.run {
            if let d = display { return SCContentFilter(display: d, excludingWindows: []) }
            return SCContentFilter(desktopIndependentWindow: window!)
        }
        // Retina は 2 倍で撮り、長い辺を maxSide に収める
        let scale = Double(filter.pointPixelScale)
        var pw = Double(w) * scale, ph = Double(h) * scale
        let longest = max(pw, ph)
        if longest > Double(maxSide) { let k = Double(maxSide) / longest; pw *= k; ph *= k }
        let cfg = SCStreamConfiguration()
        cfg.width = max(1, Int(pw)); cfg.height = max(1, Int(ph))
        cfg.showsCursor = false
        cfg.ignoreShadowsSingleWindow = true
        let image: CGImage
        do {
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        } catch {
            throw HelperError(kind: "retryable", message: "撮れませんでした（\(error.localizedDescription)）")
        }
        let url = URL(fileURLWithPath: path)
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw HelperError.fatal("cannot write \(path)")
        }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { throw HelperError.fatal("cannot write \(path)") }
        let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int) ?? 0
        var result: [String: Any] = ["width": image.width, "height": image.height, "bytes": size]
        if let win = window {
            result["app"] = win.owningApplication?.applicationName ?? ""
            result["title"] = win.title ?? ""
        }
        return result
    }
}
