// 会議 URL：判定（matchMeetingURL）、カレンダーの予定（list_events）、ブラウザのタブ（find_meeting_url）。CONTRACTS.md 6.1。
import Foundation
import AppKit
import EventKit

// ---- 会議 URL の判定（ヘルパーとコアで共通の規則） ----
//   https://meet.google.com/xxx-xxxx-xxx
//   https://zoom.us/j/… ・ https://*.zoom.us/j/… ・ /my/…
//   https://teams.microsoft.com/l/meetup-join/… ・ https://teams.live.com/meet/…
//   https://*.webex.com/…（www は除く。パスが必要）
// URL に使える ASCII の文字だけを拾うので、日本語の文に埋め込まれていても切り出せる。

private let urlCandidate = try! NSRegularExpression(
    pattern: #"https://[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+"#, options: [.caseInsensitive])
private let meetCode = try! NSRegularExpression(pattern: #"^/[a-z]{3}-[a-z]{4}-[a-z]{3}(/.*)?$"#, options: [.caseInsensitive])

/// 文の終わりの句読点や、対になっていない閉じ括弧を URL から外す
private func trimURLTail(_ s: Substring) -> String {
    var u = s
    while let last = u.last {
        if ".,;:!?'\"*".contains(last) { u.removeLast(); continue }
        if last == ")" && u.filter({ $0 == "(" }).count < u.filter({ $0 == ")" }).count { u.removeLast(); continue }
        if last == "]" && u.filter({ $0 == "[" }).count < u.filter({ $0 == "]" }).count { u.removeLast(); continue }
        break
    }
    return String(u)
}

/// 1つの URL（https:// で始まる）が会議 URL か
func isMeetingURL(_ url: String) -> Bool {
    guard url.lowercased().hasPrefix("https://") else { return false }
    let rest = url.dropFirst("https://".count)
    let authEnd = rest.firstIndex(where: { "/?#".contains($0) }) ?? rest.endIndex
    var host = Substring(rest[..<authEnd])
    if let at = host.lastIndex(of: "@") { host = host[host.index(after: at)...] }
    if let colon = host.firstIndex(of: ":") { host = host[..<colon] }
    let h = host.lowercased()
    let afterAuth = rest[authEnd...]
    let pathEnd = afterAuth.firstIndex(where: { "?#".contains($0) }) ?? afterAuth.endIndex
    let path = String(afterAuth[..<pathEnd])
    let lp = path.lowercased()

    if h == "meet.google.com" {
        return meetCode.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)) != nil
    }
    if h == "zoom.us" || h.hasSuffix(".zoom.us") {
        return (lp.hasPrefix("/j/") && lp.count > 3) || (lp.hasPrefix("/my/") && lp.count > 4)
    }
    if h == "teams.microsoft.com" { return lp.hasPrefix("/l/meetup-join/") }
    if h == "teams.live.com" { return lp.hasPrefix("/meet/") && lp.count > 6 }
    if h.hasSuffix(".webex.com") && h != "www.webex.com" { return path.count > 1 }
    return false
}

/// 文の中から最初の会議 URL を探す（なければ nil）
func matchMeetingURL(_ text: String) -> String? {
    let ns = text as NSString
    for m in urlCandidate.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
        let u = trimURLTail(Substring(ns.substring(with: m.range)))
        if isMeetingURL(u) { return u }
    }
    return nil
}

/// 複数の文を順に見て、最初に見つかった会議 URL
func matchMeetingURL(in texts: [String?]) -> String? {
    for t in texts { if let t, let u = matchMeetingURL(t) { return u } }
    return nil
}

// ---- カレンダー（EventKit） ----

let eventStore = EKEventStore()
let rfc3339: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    f.timeZone = TimeZone(identifier: "UTC")
    return f
}()
private let rfc3339Frac: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    f.timeZone = TimeZone(identifier: "UTC")
    return f
}()
/// 画面（JavaScript の toISOString）は秒の下の桁付き（2026-12-01T15:00:00.000Z）で送るので、両方を読む
func parseDate(_ s: String) -> Date? { rfc3339.date(from: s) ?? rfc3339Frac.date(from: s) }

/// 予定の読み取りの許可。未決定なら要求する（ダイアログ）。戻り値：許可されたか、されなかった理由
/// このプロセスで、許可がある状態の予定の置き場を使い始めたか（許可が出る前に作った置き場は空のままなので、作り直す）
private var storeFreshAfterGrant = false

func ensureCalendarAccess() -> (Bool, String?) {
    let status = EKEventStore.authorizationStatus(for: .event)
    if #available(macOS 14.0, *) {
        switch status {
        case .fullAccess:
            if !storeFreshAfterGrant {
                // 許可は myrec 本体が求める（0.1.20）。許可が出る前からある置き場は、作り直さないと空のまま
                eventStore.reset()
                eventStore.refreshSourcesIfNecessary()
                storeFreshAfterGrant = true
                stderrLog("calendar: full access; store refreshed (\(eventStore.calendars(for: .event).count) calendars)")
            }
            return (true, nil)
        case .writeOnly: return (false, "write-only access")
        case .denied: return (false, "denied")
        case .restricted: return (false, "restricted")
        case .notDetermined: break
        @unknown default: break
        }
    }
    let sem = DispatchSemaphore(value: 0)
    var granted = false
    var failure: String?
    let done: (Bool, Error?) -> Void = { g, e in
        granted = g
        if let e { failure = e.localizedDescription }
        sem.signal()
    }
    if #available(macOS 14.0, *) { eventStore.requestFullAccessToEvents(completion: done) }
    else { eventStore.requestAccess(to: .event, completion: done) }
    // 人がダイアログに答えるまで待つ（ほかの命令は別の列で動くので止まらない）
    if sem.wait(timeout: .now() + 300) == .timedOut { return (false, "permission request timed out") }
    if granted { eventStore.reset(); storeFreshAfterGrant = true }
    return (granted, granted ? nil : (failure ?? "denied"))
}

/// 予定の出席者（主催者を含む）。名前がなければメールアドレスを名前にする。会議室などの設備は除く
func attendees(of e: EKEvent) -> [[String: Any]] {
    var seen = Set<String>()
    var out: [[String: Any]] = []
    let all = (e.organizer.map { [$0] } ?? []) + (e.attendees ?? [])
    for p in all where p.participantType != .room && p.participantType != .resource {
        let url = p.url.absoluteString
        let email = url.lowercased().hasPrefix("mailto:") ? String(url.dropFirst(7)).removingPercentEncoding ?? String(url.dropFirst(7)) : nil
        let name = (p.name?.trimmingCharacters(in: .whitespaces)).flatMap { $0.isEmpty ? nil : $0 } ?? email ?? ""
        let key = (email ?? name).lowercased()
        if name.isEmpty || seen.contains(key) { continue }
        seen.insert(key)
        out.append(["name": name, "email": email ?? NSNull()])
        if out.count >= 50 { break }
    }
    return out
}

func listEvents(hours: Double) -> [String: Any] {
    let (ok, why) = ensureCalendarAccess()
    guard ok else {
        stderrLog("list_events: calendar not authorized (\(why ?? "?"))")
        var o: [String: Any] = ["authorized": false, "events": [Any]()]
        if let why { o["reason"] = why }
        return o
    }
    let now = Date()
    let pred = eventStore.predicateForEvents(withStart: now, end: now.addingTimeInterval(hours * 3600), calendars: nil)
    let evs = eventStore.events(matching: pred)
        .filter { !$0.isAllDay && $0.endDate > now }
        .sorted { ($0.startDate, $0.title ?? "") < ($1.startDate, $1.title ?? "") }
    let list: [[String: Any]] = evs.map { e in
        let url = matchMeetingURL(in: [e.url?.absoluteString, e.location, e.notes])
        return ["id": occurrenceID(e),
                "title": e.title ?? "",
                "start": rfc3339.string(from: e.startDate),
                "end": rfc3339.string(from: e.endDate),
                "url": url ?? NSNull(),
                "calendar": e.calendar?.title ?? NSNull(),
                "calendarId": e.calendar?.calendarIdentifier ?? NSNull(),
                "uid": e.calendarItemExternalIdentifier ?? NSNull(),
                "attendees": attendees(of: e)]
    }
    return ["authorized": true, "events": list]
}

// ---- ブラウザのタブ（AppleScript） ----

private struct ScriptBrowser { let bundleID: String; let currentTab: String; let titleProp: String }
private let scriptBrowsers: [String: ScriptBrowser] = [
    "Google Chrome": ScriptBrowser(bundleID: "com.google.Chrome", currentTab: "active tab", titleProp: "title"),
    "Microsoft Edge": ScriptBrowser(bundleID: "com.microsoft.edgemac", currentTab: "active tab", titleProp: "title"),
    "Arc": ScriptBrowser(bundleID: "company.thebrowser.Browser", currentTab: "active tab", titleProp: "title"),
    "Safari": ScriptBrowser(bundleID: "com.apple.Safari", currentTab: "current tab", titleProp: "name"),
]
let supportedURLBrowsers = ["Google Chrome", "Microsoft Edge", "Arc", "Safari"]

/// 返す値：{前面タブの URL, 前面タブの題名, 全ウィンドウのタブの URL（ウィンドウごと）, 同じく題名}
/// 一括で取るので、タブが多くても Apple Event は数回で済む。
private func tabScript(_ b: ScriptBrowser) -> String {
    """
    tell application id "\(b.bundleID)"
        set fu to missing value
        set ft to missing value
        set us to {}
        set ts to {}
        if (count of windows) > 0 then
            try
                set fu to URL of \(b.currentTab) of front window
                set ft to \(b.titleProp) of \(b.currentTab) of front window
            end try
            set us to URL of every tab of every window
            set ts to \(b.titleProp) of every tab of every window
        end if
        return {fu, ft, us, ts}
    end tell
    """
}

private func str(_ d: NSAppleEventDescriptor?) -> String? {
    guard let d, d.descriptorType != typeNull, d.descriptorType != typeType else { return nil } // missing value は typeType
    return d.stringValue
}

/// 入れ子のリストを平らにして文字列（missing value は nil）の並びにする
private func flatten(_ d: NSAppleEventDescriptor?) -> [String?] {
    guard let d else { return [] }
    if d.descriptorType == typeAEList {
        guard d.numberOfItems > 0 else { return [] }
        return (1...d.numberOfItems).flatMap { flatten(d.atIndex($0)) }
    }
    return [str(d)]
}

/// 結果の url・title・reason。NSAppleScript はメインスレッドで動かす。
func findMeetingURL(browser name: String) -> [String: Any] {
    let none: [String: Any] = ["url": NSNull(), "title": NSNull()]
    guard let b = scriptBrowsers[name] else { return none }  // 呼ぶ側で確認済み
    // 動いていなければ AppleScript を送らない（送るとブラウザが起動してしまう）
    if NSRunningApplication.runningApplications(withBundleIdentifier: b.bundleID).isEmpty {
        return none.merging(["reason": "not running"]) { $1 }
    }
    var result: NSAppleEventDescriptor?
    var err: NSDictionary?
    DispatchQueue.main.sync {
        let script = NSAppleScript(source: tabScript(b))
        result = script?.executeAndReturnError(&err)
    }
    if let err {
        let code = (err[NSAppleScript.errorNumber] as? NSNumber)?.intValue ?? 0
        let msg = err[NSAppleScript.errorMessage] as? String ?? "unknown error"
        stderrLog("find_meeting_url \(name): AppleScript error \(code): \(msg)")
        switch code {
        case -1743, -1744: return none.merging(["reason": "not authorized"]) { $1 }   // errAEEventNotPermitted / WouldRequireUserConsent
        case -600, -609: return none.merging(["reason": "not running"]) { $1 }       // procNotFound / connectionInvalid
        default: return none.merging(["reason": "applescript error \(code): \(msg)"]) { $1 }
        }
    }
    guard let r = result, r.descriptorType == typeAEList, r.numberOfItems >= 4 else {
        return none.merging(["reason": "unexpected AppleScript result"]) { $1 }
    }
    // 前面ウィンドウの表示中のタブを優先
    if let fu = str(r.atIndex(1)), let u = matchMeetingURL(fu) {
        return ["url": u, "title": str(r.atIndex(2)) ?? NSNull()]
    }
    let urls = flatten(r.atIndex(3)), titles = flatten(r.atIndex(4))
    for (i, u) in urls.enumerated() {
        if let u, let m = matchMeetingURL(u) {
            return ["url": m, "title": (i < titles.count ? titles[i] : nil) ?? NSNull()]
        }
    }
    return none
}
